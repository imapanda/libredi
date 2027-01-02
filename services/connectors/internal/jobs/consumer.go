package jobs

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"regexp"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/guard"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// JobContext tells a handler about its run.
type JobContext struct {
	Attempt     int  // which claim of the job this is; more than 1 after a crash or a failure
	LastAttempt bool // a failure now dead-letters the job
}

// Handler runs one job. Its context is cancelled when the consumer takes the job back:
// stopping and out of grace, lease lost to another replica, or timeout. Return an error
// marked with retry.Permanent for a job that will never work: it is dead-lettered at once.
type Handler func(ctx context.Context, job ClaimedJob, jc JobContext) error

// Options configure a Consumer. Zero values take the defaults of @libredi/jobs.
type Options struct {
	Queue       Queue
	Queues      []string // in order of priority
	Handler     Handler
	Concurrency int           // jobs at the same time; 4
	Lease       time.Duration // 30 s
	Heartbeat   time.Duration // lease renewal period; Lease/3; negative turns it off
	Timeout     time.Duration // longest run of a job; 5 min; negative turns it off
	Poll        time.Duration // wait when no job was ready; 500 ms
	MaxAttempts int           // 5
	// Backoff gives the delay before a failed job is tried again, from the number of the
	// attempt that failed. Default: exponential with full jitter, up to 1 s, 2 s, ... 60 s.
	Backoff func(attempt int) time.Duration
	// CompleteRetry is the first wait before the completion of a job done is tried again
	// with the same claim, when the statement failed (a database blip); it doubles up to
	// 5 s. 200 ms.
	CompleteRetry time.Duration
	Logger        *slog.Logger
	// Result, when set, gives the messages to send when a job ends, done or given up on,
	// in the same transaction as its end. err is nil for a job done. A job given back
	// for a retry, or whose lease was lost, has no result yet.
	Result func(job ClaimedJob, err error) []Outgoing
	// Metrics, when set, receives libredi_jobs_total, libredi_job_duration_seconds and
	// libredi_job_wait_seconds, as @libredi/service-kit counts them.
	Metrics *obs.Registry
}

type jobMetrics struct {
	total, duration, wait *obs.Metric
}

// ExponentialBackoff is the default Backoff.
func ExponentialBackoff(attempt int) time.Duration {
	ceiling := min(60*time.Second, time.Second<<min(attempt-1, 6))
	return rand.N(ceiling + 1)
}

// StopReport says how a Stop went.
type StopReport struct {
	Finished int // jobs done, or given back by their own failure, within the grace period
	Released int // jobs still running when it ran out, given back ready at once
	// Completing are jobs done whose completion still fails: they are not given back, which
	// would run them again at once, but left to their lease.
	Completing int
	// Left are jobs still running that could not be given back, the queue not answering: they come
	// back when their lease runs out.
	Left int
}

// Consumer takes jobs from queues and runs them.
type Consumer struct {
	o       Options
	m       *jobMetrics
	mu      sync.Mutex
	running map[*run]struct{}
	slot    chan struct{} // a job finished, or stop: the loop looks again
	claims  context.Context
	// endClaims ends the claim under way, when Stop has waited for it long enough.
	endClaims context.CancelFunc
	stop      chan struct{}
	halted    chan struct{} // closed when Stop has returned: completions still pending give up
	loop      chan struct{} // closed when the loop has exited
	started   bool
}

type run struct {
	job       ClaimedJob
	cancel    context.CancelCauseFunc
	done      chan struct{}
	abandoned bool // given back or lost: nothing more is done to the job
	succeeded bool // the handler returned nil: the job is never given back, only completed
}

var (
	errLost     = errors.New("the lease on the job was lost")
	errStopping = errors.New("the consumer is stopping")
	errTimeout  = errors.New("the job ran past its timeout")
)

// NewConsumer validates the options and fills in the defaults.
func NewConsumer(o Options) (*Consumer, error) {
	if o.Queue == nil || o.Handler == nil || len(o.Queues) == 0 {
		return nil, errors.New("jobs: Queue, Queues and Handler are required")
	}
	for _, q := range o.Queues {
		if err := checkWithDeadLetter(q); err != nil {
			return nil, err
		}
	}
	if o.Concurrency == 0 {
		o.Concurrency = 4
	}
	if o.Lease == 0 {
		o.Lease = 30 * time.Second
	}
	if o.Heartbeat == 0 {
		o.Heartbeat = o.Lease / 3
	}
	if o.Timeout == 0 {
		o.Timeout = 5 * time.Minute
	}
	if o.Poll == 0 {
		o.Poll = 500 * time.Millisecond
	}
	if o.MaxAttempts == 0 {
		o.MaxAttempts = 5
	}
	if o.Backoff == nil {
		o.Backoff = ExponentialBackoff
	}
	if o.CompleteRetry <= 0 {
		o.CompleteRetry = 200 * time.Millisecond
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	switch {
	case o.Concurrency < 1, o.Lease < 0, o.MaxAttempts < 1:
		return nil, errors.New("jobs: Concurrency, Lease and MaxAttempts must be positive")
	case o.Heartbeat > 0 && o.Heartbeat >= o.Lease:
		return nil, fmt.Errorf("jobs: Heartbeat %v must be shorter than the lease of %v", o.Heartbeat, o.Lease)
	}
	c := &Consumer{o: o, running: map[*run]struct{}{}, slot: make(chan struct{}, 1),
		stop: make(chan struct{}), halted: make(chan struct{}), loop: make(chan struct{})}
	c.claims, c.endClaims = context.WithCancel(context.Background())
	if o.Metrics != nil {
		c.m = &jobMetrics{
			total:    o.Metrics.Counter("libredi_jobs_total", "Jobs processed, by outcome: succeeded, retried or dead_lettered", "queue", "type", "outcome"),
			duration: o.Metrics.Histogram("libredi_job_duration_seconds", "Time to process a job", "queue", "type"),
			wait:     o.Metrics.Histogram("libredi_job_wait_seconds", "Time a job waited in its queue before it was taken", "queue", "type"),
		}
	}
	return c, nil
}

// Start starts taking jobs and returns at once. It runs until Stop.
func (c *Consumer) Start() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.started {
		return
	}
	c.started = true
	go c.takeJobs()
}

// Running returns the number of jobs that run now.
func (c *Consumer) Running() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.running)
}

func (c *Consumer) stopping() bool {
	select {
	case <-c.stop:
		return true
	default:
		return false
	}
}

func (c *Consumer) wake() {
	select {
	case c.slot <- struct{}{}:
	default:
	}
}

// maxClaimBackoff is the longest wait between two claims while the queue cannot be read.
const maxClaimBackoff = 10 * time.Second

// claimBackoff is how long to wait after claims have failed `failures` times in a row: twice as
// long each time from poll, 10 s at most, and half as much again at random, so that the replicas
// do not come back together to a database that has just started.
func claimBackoff(poll time.Duration, failures int) time.Duration {
	d := min(poll<<min(failures-1, 10), max(poll, maxClaimBackoff))
	return d + rand.N(d/2+1)
}

func (c *Consumer) takeJobs() {
	defer close(c.loop)
	ctx := c.claims
	failures := 0 // rounds in a row in which a queue could not be read
	for !c.stopping() {
		claimed, failed := 0, false
		for _, q := range c.o.Queues {
			free := c.o.Concurrency - c.Running()
			if free <= 0 || c.stopping() {
				break
			}
			jobs, err := c.o.Queue.Claim(ctx, q, free, c.o.Lease)
			if err != nil {
				failed = true
				if !c.stopping() {
					obs.LogError(ctx, c.o.Logger, "could not claim jobs", err, "queue", q, "failures", failures+1)
				}
				continue
			}
			var unrun []Claim
			for _, job := range jobs {
				claimed++
				if c.stopping() {
					unrun = append(unrun, job.Claim) // handed over while stopping
					continue
				}
				c.launch(job)
			}
			c.giveBack(unrun)
		}
		if claimed > 0 && c.Running() < c.o.Concurrency {
			continue
		}
		wait, freed := c.o.Poll, c.slot
		if failed {
			failures++
			// A slot that frees does not cut this wait short: the queue is what is missing.
			wait, freed = claimBackoff(c.o.Poll, failures), nil
		} else {
			failures = 0
		}
		timer := time.NewTimer(wait)
		select {
		case <-c.stop:
		case <-freed:
		case <-timer.C:
		}
		timer.Stop()
	}
}

// giveBackWithin is how long a service that stops takes at most to give its jobs back.
const giveBackWithin = 2 * time.Second

// giveBack gives jobs back, ready at once, and returns how many were. It stops at the first that
// the queue does not take in time: the others would wait as long, and all of them come back when
// their leases run out.
func (c *Consumer) giveBack(claims []Claim) int {
	ctx, cancel := context.WithTimeout(context.Background(), giveBackWithin)
	defer cancel()
	released := 0
	for _, claim := range claims {
		ok, err := c.o.Queue.Release(ctx, claim, 0)
		if err != nil {
			obs.LogWarn(ctx, c.o.Logger, "could not give a job back: it comes back when its lease ends", err, "left", len(claims)-released)
			break
		}
		if ok {
			released++
		}
	}
	return released
}

func (c *Consumer) launch(job ClaimedJob) {
	ctx, cancel := context.WithCancelCause(context.Background())
	r := &run{job: job, cancel: cancel, done: make(chan struct{})}
	c.mu.Lock()
	c.running[r] = struct{}{}
	c.mu.Unlock()
	go func() {
		defer func() {
			cancel(nil)
			c.mu.Lock()
			delete(c.running, r)
			c.mu.Unlock()
			close(r.done)
			c.wake()
		}()
		c.work(ctx, r)
	}()
}

// jobType is the pattern of job-envelope.schema.json.
var jobType = regexp.MustCompile(`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`)

// envelopeFields are the fields of a job envelope that say how to follow the job; nothing
// else of the job is read here.
type envelopeFields struct {
	Type          string `json:"type"`
	Traceparent   string `json:"traceparent"`
	MessageID     string `json:"messageId"`
	CorrelationID string `json:"correlationId"`
}

// follow returns the job's type and a context holding its trace and its logger: every
// line logged for the job carries traceId, spanId, messageId and correlationId.
func (c *Consumer) follow(ctx context.Context, job ClaimedJob) (string, context.Context, *slog.Logger) {
	var e envelopeFields
	_ = json.Unmarshal(job.Message, &e)
	trace, ok := obs.ParseTraceparent(e.Traceparent)
	if ok {
		trace = trace.Child()
	} else {
		trace = obs.NewTrace()
	}
	kind := e.Type
	if len(kind) > 64 || !jobType.MatchString(kind) {
		kind = "unknown" // a label is never made of what a job carries
	}
	log := c.o.Logger.With(obs.WorkFields(trace, e.MessageID, e.CorrelationID)...).With("queue", job.Queue, "jobId", job.ID, "type", kind)
	return kind, obs.WithLogger(obs.WithTrace(ctx, trace), log), log
}

func (c *Consumer) count(job ClaimedJob, kind, outcome string) {
	if c.m != nil {
		c.m.total.Inc(job.Queue, kind, outcome)
	}
}

func (c *Consumer) work(ctx context.Context, r *run) {
	job, o := r.job, c.o
	kind, ctx, log := c.follow(ctx, job)
	bg := context.WithoutCancel(ctx) // queue statements outlive the job's own context
	if c.m != nil && !job.EnqueuedAt.IsZero() {
		c.m.wait.Observe(time.Since(job.EnqueuedAt).Seconds(), job.Queue, kind)
	}
	if job.Attempt > o.MaxAttempts {
		reason := fmt.Sprintf("claimed %d times and never finished: it keeps stopping its worker", job.Attempt)
		if ok, _ := o.Queue.DeadLetter(bg, job.Claim, reason, c.result(job, ErrPoison)...); ok {
			c.count(job, kind, "dead_lettered")
			log.Error("job given up on: it keeps stopping its worker", "attempt", job.Attempt)
		}
		return
	}
	// The heartbeat stops before the job is given back or deferred, and the stop waits for a
	// renewal under way (a lease at most): no renewal of this claim may come after it, since a
	// deferred job's next claim has the same attempt. It keeps the lease while a completion is
	// tried again (complete).
	stopHeartbeat := func() {}
	if o.Heartbeat > 0 {
		hbDone, hbExited := make(chan struct{}), make(chan struct{})
		stopHeartbeat = sync.OnceFunc(func() {
			close(hbDone)
			wait := time.NewTimer(cmp.Or(o.Lease, time.Minute))
			defer wait.Stop()
			select {
			case <-hbExited:
			case <-wait.C:
			}
		})
		defer stopHeartbeat()
		go func() {
			defer close(hbExited)
			c.heartbeat(bg, r, hbDone, log)
		}()
	}
	started := time.Now()
	result := make(chan error, 1)
	go func() {
		jc := JobContext{Attempt: job.Attempt, LastAttempt: job.Attempt >= o.MaxAttempts}
		// A handler that panics fails its job, as an error would; the other jobs go on.
		result <- guard.Run(func() error { return o.Handler(ctx, job, jc) })
	}()
	var timeout <-chan time.Time
	if o.Timeout > 0 {
		timer := time.NewTimer(o.Timeout)
		defer timer.Stop()
		timeout = timer.C
	}
	var err error
	select {
	case err = <-result:
	case <-timeout:
		// A handler that hangs would renew its lease forever: abort it and count a failure.
		// The handler may still be running; once the job is claimed again it is fenced out.
		r.cancel(errTimeout)
		err = errTimeout
	}
	if c.m != nil {
		c.m.duration.Observe(time.Since(started).Seconds(), job.Queue, kind)
	}
	// One critical section: once succeeded is set, Stop no longer gives the job back.
	c.mu.Lock()
	abandoned := r.abandoned
	if !abandoned && err == nil {
		r.succeeded = true
	}
	c.mu.Unlock()
	if abandoned {
		return
	}
	if err == nil {
		c.complete(bg, ctx, r, kind, log, started)
		return
	}
	stopHeartbeat()
	c.fail(bg, job, kind, log, err)
}

// completeRetryCeiling caps the wait between two completions of one job.
const completeRetryCeiling = 5 * time.Second

// complete ends a job whose handler succeeded. When the statement fails (a restart of
// PostgreSQL, a dropped connection), it is tried again with the same claim, with a backoff,
// while the heartbeat keeps the lease: left to its lease, the job would be claimed again
// and its file sent a second time, and its claims counted towards a dead letter (#428).
// It gives up when the claim is lost (runCtx is cancelled with errLost), when Stop has
// returned, or, without a heartbeat, when the lease it was claimed with has run out.
func (c *Consumer) complete(ctx, runCtx context.Context, r *run, kind string, log *slog.Logger, started time.Time) {
	job, o := r.job, c.o
	wait := o.CompleteRetry
	for try := 1; ; try++ {
		tryCtx, cancel := context.WithTimeout(ctx, max(o.Lease/3, time.Second))
		ok, qerr := o.Queue.Complete(tryCtx, job.Claim, c.result(job, nil)...)
		cancel()
		switch {
		case qerr == nil && ok:
			c.count(job, kind, "succeeded")
			log.Info("job done", "attempt", job.Attempt, "durationMs", time.Since(started).Milliseconds(),
				"completeTries", try)
			return
		case qerr == nil:
			log.Warn("job finished after its lease was lost", "attempt", job.Attempt)
			return
		}
		if why := c.giveUpCompleting(runCtx, job); why != "" {
			obs.LogError(ctx, log, "job done but not completed, "+why+": it may run again", qerr,
				"attempt", job.Attempt, "completeTries", try)
			return
		}
		obs.LogError(ctx, log, "job done but not completed: trying again with the same claim", qerr,
			"attempt", job.Attempt, "completeTries", try, "delayMs", wait.Milliseconds())
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-runCtx.Done():
		case <-c.halted:
		}
		timer.Stop()
		wait = min(2*wait, completeRetryCeiling)
	}
}

// giveUpCompleting says why the completion of a job done stops being tried, or "".
func (c *Consumer) giveUpCompleting(runCtx context.Context, job ClaimedJob) string {
	lost := errors.Is(context.Cause(runCtx), errLost)
	select {
	case <-c.halted:
		return "and the consumer has stopped"
	default:
	}
	switch {
	case lost:
		return "and its lease is lost"
	case c.o.Heartbeat < 0 && time.Now().After(job.LeaseEndsAt):
		return "and its lease has run out"
	}
	return ""
}

func (c *Consumer) heartbeat(ctx context.Context, r *run, done <-chan struct{}, log *slog.Logger) {
	ticker := time.NewTicker(c.o.Heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			select {
			case <-done: // stopped as the tick came: no renewal after the stop
				return
			default:
			}
			// Well within the lease: a renewal that hangs must leave time for the next ones, and for
			// the work to stop before another replica has the job.
			renewal, cancel := context.WithTimeout(ctx, max(c.o.Lease/3, time.Second))
			kept, err := c.o.Queue.Extend(renewal, r.job.Claim, c.o.Lease)
			cancel()
			if err != nil {
				obs.LogWarn(ctx, log, "could not renew the lease", err)
				continue
			}
			if !kept {
				c.mu.Lock()
				first := !r.abandoned
				r.abandoned = true
				c.mu.Unlock()
				if first {
					log.Warn("lease lost: another replica has the job", "attempt", r.job.Attempt)
					r.cancel(errLost)
				}
				return
			}
		}
	}
}

func (c *Consumer) result(job ClaimedJob, err error) []Outgoing {
	if c.o.Result == nil {
		return nil
	}
	var out []Outgoing
	// A job whose result meets a bug ends without one: left unfinished, it would come back for ever.
	if bug := guard.Run(func() error { out = c.o.Result(job, err); return nil }); bug != nil {
		obs.LogError(context.Background(), c.o.Logger, "the job ends without its result", bug, "queue", job.Queue, "jobId", job.ID)
		return nil
	}
	return out
}

// ErrBusy is what a handler returns, wrapped, when it could not start the job yet (for instance
// its endpoint has all the deliveries it may take at once, or no destination here serves its
// environment): the job is deferred, its attempt not counted, for the wait in retry.After, or
// DefaultBusyDelay. It never runs out of attempts meanwhile, so the handler bounds how long it
// answers so (the service gives up after a wait of its own and fails the job).
var ErrBusy = errors.New("jobs: busy, the job waits")

// DefaultBusyDelay is how long a job its handler was too busy for waits.
const DefaultBusyDelay = 5 * time.Second

// ErrPoison is the error given to Options.Result for a job claimed more than MaxAttempts
// times without ever finishing: it keeps stopping its worker.
var ErrPoison = errors.New("jobs: the job keeps stopping its worker")

// fail gives a failed job back with a backoff, or dead-letters it.
// fail gives a failed job back with a backoff, or dead-letters it. The reason stored with
// a dead letter keeps the error's text; logs only say its kind (docs/observability.md).
func (c *Consumer) fail(ctx context.Context, job ClaimedJob, kind string, log *slog.Logger, err error) {
	o := c.o
	if errors.Is(err, ErrBusy) {
		delay, ok := retry.AfterOf(err)
		if !ok || delay <= 0 {
			delay = DefaultBusyDelay
		}
		switch ok, qerr := o.Queue.Defer(ctx, job.Claim, delay); {
		case qerr != nil:
			obs.LogError(ctx, log, "could not give the job back", qerr)
		case ok:
			c.count(job, kind, "deferred")
			log.Debug("job deferred: its handler is busy", "delayMs", delay.Milliseconds())
		default:
			log.Debug("job not deferred: its claim is no longer the current one", "attempt", job.Attempt)
		}
		return
	}
	if retry.IsPermanent(err) || job.Attempt >= o.MaxAttempts {
		reason := err.Error()
		if !retry.IsPermanent(err) {
			reason = fmt.Sprintf("%d attempts, the last failed: %v", job.Attempt, err)
		}
		ok, qerr := o.Queue.DeadLetter(ctx, job.Claim, reason, c.result(job, err)...)
		switch {
		case qerr != nil:
			obs.LogError(ctx, log, "could not give the failed job back", qerr)
		case ok:
			c.count(job, kind, "dead_lettered")
			obs.LogError(ctx, log, "job given up on", err, "attempt", job.Attempt, "permanent", retry.IsPermanent(err))
		}
		return
	}
	delay := o.Backoff(job.Attempt)
	ok, qerr := o.Queue.Release(ctx, job.Claim, delay)
	switch {
	case qerr != nil:
		obs.LogError(ctx, log, "could not give the failed job back", qerr)
	case ok:
		c.count(job, kind, "retried")
		obs.LogWarn(ctx, log, "job will be tried again", err, "attempt", job.Attempt, "delayMs", delay.Milliseconds())
	}
}

// Stop stops taking jobs, lets the running ones finish for grace (8 s when zero), then
// cancels the others and gives them back, ready at once, so that another replica takes
// them now rather than when their lease runs out. It returns within grace and giveBackWithin,
// also when the queue does not answer.
func (c *Consumer) Stop(grace time.Duration) StopReport {
	if grace == 0 {
		grace = 8 * time.Second
	}
	c.mu.Lock()
	started := c.started
	deadline := time.NewTimer(grace)
	defer deadline.Stop()
	select {
	case <-c.stop:
	default:
		close(c.stop)
	}
	c.mu.Unlock()
	if started {
		// A claim under way is waited for, since it may bring jobs to hand back; for a quarter of the
		// grace at most, as a database that does not answer would take all of it. What PostgreSQL
		// claimed all the same comes back when its lease ends, with one attempt spent.
		claiming := time.AfterFunc(grace/4, c.endClaims)
		<-c.loop
		claiming.Stop()
	}
	c.endClaims()
	c.mu.Lock()
	runs := make([]*run, 0, len(c.running))
	for r := range c.running {
		runs = append(runs, r)
	}
	c.mu.Unlock()

	for _, r := range runs {
		select {
		case <-r.done:
			continue
		case <-deadline.C:
		}
		break
	}
	var report StopReport
	var unfinished []Claim
	for _, r := range runs {
		select {
		case <-r.done:
			report.Finished++
			continue
		default:
		}
		c.mu.Lock()
		already, succeeded := r.abandoned, r.succeeded
		if !succeeded {
			r.abandoned = true
		}
		c.mu.Unlock()
		if already {
			continue // its lease was lost: another replica has it
		}
		if succeeded {
			// Done, its completion still failing: given back, it would run again at once.
			report.Completing++
			continue
		}
		r.cancel(errStopping)
		unfinished = append(unfinished, r.job.Claim)
	}
	report.Released = c.giveBack(unfinished)
	report.Left = len(unfinished) - report.Released
	// The completions still pending give up: they are left to their lease.
	c.mu.Lock()
	select {
	case <-c.halted:
	default:
		close(c.halted)
	}
	c.mu.Unlock()
	return report
}
