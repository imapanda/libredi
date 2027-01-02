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
	"sync/atomic"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/commit"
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

// DefaultConcurrency is how many jobs a consumer runs at the same time.
const DefaultConcurrency = 4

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
	// RetryFor, when set, is how long after it was sent a job that fails for what may pass is
	// tried again, RetryDelay apart, its attempts not counted: an outage of some hours of what
	// the job needs. MaxAttempts then counts the failures after that, the runs past Timeout, the
	// panics, and the claims that never ended. A queue that does not say when a job was sent has none.
	RetryFor time.Duration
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
	// NoLetter, when set, says that a job given up on leaves no dead letter: its sender learns it
	// from the result, keeps the reason, and sends another job when it is time. One that has no
	// result (an envelope that cannot be trusted) is dead-lettered whatever this says.
	NoLetter func(job ClaimedJob) bool
	// Busy, when set, gives the groups whose jobs are left in the queue for now, from the number of
	// jobs of each group that run: a handler would answer ErrBusy. A backlog for one of them then
	// costs nothing, rather than a claim and a deferral for each of its jobs, over and over.
	Busy func(running map[string]int) []string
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

// maxRetryDelay is the longest a job waits for what it needs, before the random part.
const maxRetryDelay = 5 * time.Minute

// RetryDelay is how long to wait before trying again what has failed for a while: a fifth of that
// time, 2 s at least and 5 minutes at most, and as much again at random.
func RetryDelay(failing time.Duration) time.Duration {
	d := min(max(failing/5, 2*time.Second), maxRetryDelay)
	return d + rand.N(d)
}

// maxAskedDelay bounds the wait that what a job needs asks for.
const maxAskedDelay = time.Hour

// RetryDelayFor is RetryDelay, or the wait the error asks for (retry.After) when it is longer, an
// hour at most: a receiver that answered 429 or 503 with Retry-After.
func RetryDelayFor(err error, failing time.Duration) time.Duration {
	asked, _ := retry.AfterOf(err)
	return max(RetryDelay(failing), min(asked, maxAskedDelay))
}

// StopReport says how a Stop went.
type StopReport struct {
	Finished int // jobs done, or given back by their own failure, within the grace period
	Released int // jobs still running when it ran out, given back ready at once
	// Completing are jobs done whose completion still fails, and jobs past NoReturn that did not
	// end in time: they are not given back, which would run them again at once, but left to their
	// lease.
	Completing int
	// Left are jobs still running that could not be given back (the database does not answer):
	// another replica takes them when their lease ends.
	Left int
}

// Consumer takes jobs from queues and runs them.
type Consumer struct {
	o       Options
	m       *jobMetrics
	mu      sync.Mutex
	running map[*run]struct{}
	slot    chan struct{} // a job finished, or stop: the loop looks again
	stop    chan struct{}
	halted  chan struct{} // closed when Stop has returned: completions still pending give up
	loop    chan struct{} // closed when the loop has exited
	started bool
	// claims is the context of the claims, which Stop ends when one does not answer.
	claims    context.Context
	endClaims context.CancelFunc
	claimed   atomic.Int64 // when the queue last answered a claim, in Unix nanoseconds
}

type run struct {
	job       ClaimedJob
	claimed   time.Time // just before the claim was asked for: its lease ends no sooner than Lease later
	cancel    context.CancelCauseFunc
	done      chan struct{}
	abandoned bool // given back or lost: nothing more is done to the job
	expired   bool // abandoned because its lease could not be renewed: it may still be this replica's
	succeeded bool // the handler returned nil: the job is never given back, only completed
	settling  bool // work itself ends the job: Stop leaves it to it
	// quiet stops the heartbeat, and waits for a renewal under way: nothing renews the claim after it.
	quiet func()
	// steps are those of the handler that cannot be undone, for Stop to wait for (internal/commit).
	steps     commit.Marker
	committed bool // the handler called NoReturn: the job ends by its answer, and is not given back
	allow     chan time.Duration
}

type runKey struct{}

// handle is what a handler finds of its run in its context.
type handle struct {
	commit func(context.Context) error
	allow  chan time.Duration
}

// NoReturn is for a handler to call right before a step that may be seen outside even if it seems
// to fail, such as the end of a mail: with the context the handler was given, or one made from it.
//
// It renews the lease and marks the job, and an error means the job is no longer this consumer's (or
// that nobody can tell): the step must not be taken. From then on the step is not taken twice, unless
// the handler returns an error that is not permanent, which says it was not done:
//   - the timeout of the job no longer applies, so the handler bounds what is left itself;
//   - Stop waits for it CommitGrace longer, then cancels the handler and lets its answer end the job,
//     instead of giving the job back;
//   - after a crash, or a lease lost meanwhile, the next claim finds the mark, and ends the job with
//     ErrInterrupted without running it.
func NoReturn(ctx context.Context) error {
	if h, ok := ctx.Value(runKey{}).(handle); ok {
		return h.commit(ctx)
	}
	return nil // not run by a consumer
}

// Allow is for a handler that knows how long its work may take from now, such as by the size of what
// it sends: this replaces the timeout of the job.
func Allow(ctx context.Context, d time.Duration) {
	if h, ok := ctx.Value(runKey{}).(handle); ok {
		select {
		case h.allow <- d:
		default: // asked for already
		}
	}
}

// ErrInterrupted is the error given to Options.Result for a job whose last run was past NoReturn and
// did not end it.
var ErrInterrupted = errors.New("jobs: the last run of the job stopped past the point of no return")

func (c *Consumer) commit(ctx, runCtx context.Context, r *run) (err error) {
	// A step for Stop too, which then waits for it: it begins before the mark is written, and not at
	// all once the consumer stops. Once taken, it ends with the job; when it is refused, after the
	// last statement on the claim, which Stop may then defer.
	end, err := commit.Begin(commit.With(ctx, &r.steps))
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			end()
		}
	}()
	tryCtx, cancel := c.statement(ctx)
	kept, err := c.o.Queue.Commit(tryCtx, r.job.Claim, c.o.Lease)
	cancel()
	if err != nil {
		return fmt.Errorf("the lease of the job could not be renewed: %w", err)
	}
	if !kept {
		return errLost
	}
	c.mu.Lock()
	switch {
	case runCtx.Err() != nil: // timed out, or stopped
		err = context.Cause(runCtx)
	case r.abandoned:
		err = errLost
	default:
		r.committed = true
	}
	c.mu.Unlock()
	if err != nil {
		// Given back while the statement was on its way: the mark must not stay on a job whose step was
		// not taken.
		free, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, _ = c.o.Queue.Release(free, r.job.Claim, 0)
	}
	return err
}

var (
	errLost     = errors.New("the lease on the job was lost")
	errStopping = errors.New("the consumer is stopping")
	errTimeout  = errors.New("the job ran past its timeout")
)

// ErrTimeout is the cause of the end of a handler's context when the job ran past Options.Timeout.
var ErrTimeout = errTimeout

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
		o.Concurrency = DefaultConcurrency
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
			total:    o.Metrics.Counter("libredi_jobs_total", "Jobs processed, by outcome: succeeded, retried, dead_lettered or given_up (no letter: its sender tries again)", "queue", "type", "outcome"),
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

// Taking reports whether the consumer takes jobs: it is not stopping, and the queue answered a claim
// within d, or every worker has a job.
func (c *Consumer) Taking(d time.Duration) bool {
	return !c.stopping() && (time.Since(time.Unix(0, c.claimed.Load())) < d || c.Running() >= c.o.Concurrency)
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

// statement bounds one statement of the queue. A database that stops answering with its
// connections open (a network partition) fails nothing by itself: without a limit, it would hold
// the job's slot, the loop or Stop for as long as TCP waits, a quarter of an hour. Shorter than the
// limit of every statement of the service (internal/database), which knows nothing of a lease: that
// one is for the statements of the others.
func (c *Consumer) statement(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, max(c.o.Lease/3, time.Second))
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
			asked := time.Now()
			claimCtx, cancel := c.statement(ctx)
			jobs, err := c.claim(claimCtx, q, free)
			cancel()
			if err != nil {
				failed = true
				if !c.stopping() {
					// What was claimed before it failed is held, and runs.
					obs.LogError(ctx, c.o.Logger, "could not claim jobs", err, "queue", q, "claimed", len(jobs), "failures", failures+1)
				}
			} else {
				c.claimed.Store(time.Now().UnixNano())
			}
			for _, job := range jobs {
				claimed++
				if c.stopping() {
					// Handed over while stopping: straight back, unrun, its attempt not counted.
					deferCtx, cancel := c.statement(ctx)
					if _, err := c.o.Queue.Defer(deferCtx, job.Claim, 0); err != nil {
						obs.LogWarn(ctx, c.o.Logger, "could not give a job back while stopping: it waits for its lease to end", err,
							"queue", q, "jobId", job.ID)
					}
					cancel()
					continue
				}
				c.launch(job, asked)
			}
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

// claim takes up to free jobs, one at a time when some groups may become busy with the jobs taken:
// what Busy says changes with each job that starts.
func (c *Consumer) claim(ctx context.Context, queue string, free int) ([]ClaimedJob, error) {
	if c.o.Busy == nil {
		return c.o.Queue.Claim(ctx, queue, free, c.o.Lease)
	}
	c.mu.Lock()
	running := map[string]int{}
	for r := range c.running {
		running[r.job.Group]++
	}
	c.mu.Unlock()
	return c.o.Queue.ClaimExcept(ctx, queue, 1, c.o.Lease, c.o.Busy(running))
}

func (c *Consumer) launch(job ClaimedJob, claimed time.Time) {
	runCtx, cancel := context.WithCancelCause(context.Background())
	r := &run{job: job, claimed: claimed, cancel: cancel, done: make(chan struct{}), allow: make(chan time.Duration, 1)}
	ctx := context.WithValue(runCtx, runKey{}, handle{allow: r.allow,
		commit: func(ctx context.Context) error { return c.commit(ctx, runCtx, r) }})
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
	if job.Committed || job.Attempt > o.MaxAttempts {
		if !c.settle(r) {
			return // given back already
		}
	}
	if job.Committed {
		// The step may have been taken: a person looks, rather than it being taken again. Before the
		// count of the attempts, which would say something else of the same job.
		endCtx, cancel := c.statement(bg)
		defer cancel()
		if outcome, ok, err := c.giveUp(endCtx, job, ErrInterrupted.Error(), ErrInterrupted); ok {
			c.count(job, kind, outcome)
			log.Error("job given up on: its last run stopped past the point of no return", "attempt", job.Attempt)
		} else if err != nil {
			obs.LogError(ctx, log, "could not give up on the job", err)
		}
		return
	}
	if job.Attempt > o.MaxAttempts {
		reason := fmt.Sprintf("claimed %d times and never finished: its worker was stopped each time, or the last time", job.Attempt)
		endCtx, cancel := c.statement(bg)
		defer cancel()
		outcome, ok, qerr := c.giveUp(endCtx, job, reason, ErrPoison)
		switch {
		case qerr != nil:
			// Not run, and not lost: its lease ends, and the next claim gives it up again.
			obs.LogError(bg, log, "could not give up on a job that keeps stopping its worker", qerr, "attempt", job.Attempt)
		case ok:
			c.count(job, kind, outcome)
			log.Error("job given up on: its worker stopped before its end each time, or the last time", "attempt", job.Attempt)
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
		c.mu.Lock()
		abandoned := r.abandoned
		r.quiet = stopHeartbeat
		c.mu.Unlock()
		if abandoned {
			close(hbExited)
			return // given back before it began: nothing may renew its claim
		}
		go func() {
			defer close(hbExited)
			c.heartbeat(bg, r, hbDone, log)
		}()
	}
	started := time.Now()
	result := make(chan error, 1)
	go func() {
		result <- func() (err error) {
			defer obs.Recovered(&err) // the failure of this job, not of every other one
			return o.Handler(commit.With(ctx, &r.steps), job, JobContext{Attempt: job.Attempt, LastAttempt: job.Attempt >= o.MaxAttempts})
		}()
	}()
	err := c.await(r, result)
	if c.m != nil {
		c.m.duration.Observe(time.Since(started).Seconds(), job.Queue, kind)
	}
	// One critical section: once one of the two is set, Stop no longer gives the job back. A delivery
	// that ended well as its lease did is completed all the same: the claim is refused if another
	// replica has the job, and the file would be sent a second time otherwise.
	c.mu.Lock()
	abandoned := r.abandoned && (err != nil || !r.expired)
	if !abandoned {
		r.succeeded, r.settling = err == nil, err != nil
	}
	if bug := (*obs.PanicError)(nil); r.committed && errors.As(err, &bug) {
		// It says nothing of the step, which may have been taken: the job ends as after a crash.
		err = retry.Permanent(fmt.Errorf("%w: %w", ErrInterrupted, err))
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
	if !retry.IsPermanent(err) && (errors.Is(err, commit.ErrStopping) || errors.Is(context.Cause(ctx), errStopping)) {
		// Cut short by the stop: it did not fail, and its attempt is not counted, which could be its
		// last. Another replica has it now.
		endCtx, cancel := c.statement(bg)
		defer cancel()
		if ok, qerr := o.Queue.Defer(endCtx, job.Claim, 0); qerr != nil || !ok {
			obs.LogWarn(ctx, log, "could not give the job back", qerr)
		}
		return
	}
	c.fail(bg, job, kind, log, err)
}

// await waits for the answer of a handler, or its timeout.
func (c *Consumer) await(r *run, result <-chan error) error {
	if c.o.Timeout <= 0 {
		return <-result
	}
	timer := time.NewTimer(c.o.Timeout)
	defer timer.Stop()
	for {
		select {
		case err := <-result:
			return err
		case d := <-r.allow:
			timer.Reset(d)
		case <-timer.C:
			c.mu.Lock()
			committed := r.committed
			if !committed {
				// A handler that hangs would renew its lease forever: abort it and count a failure.
				// The handler may still be running; once the job is claimed again it is fenced out.
				r.cancel(errTimeout)
			}
			c.mu.Unlock()
			if committed {
				return <-result // tried again, it could do twice what it is doing (NoReturn)
			}
			return errTimeout
		}
	}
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
		tryCtx, cancel := c.statement(ctx)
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
		lost := runCtx.Done()
		if runCtx.Err() != nil && !errors.Is(context.Cause(runCtx), errLost) {
			lost = nil // stopped past NoReturn: the claim is still ours
		}
		select {
		case <-timer.C:
		case <-lost:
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

// heartbeat renews the lease of a running job. It stops the handler when another replica has
// the job, and when no renewal succeeded for the whole lease: another replica may then have it
// too, and the file would be sent by both. A job done keeps being renewed while its completion
// is tried again (complete): stopping it there would only send its file a second time. So does a
// job past NoReturn, which nobody runs again: stopping it would only lose the answer it waits for.
func (c *Consumer) heartbeat(ctx context.Context, r *run, done <-chan struct{}, log *slog.Logger) {
	ticker := time.NewTicker(c.o.Heartbeat)
	defer ticker.Stop()
	ends := r.claimed.Add(c.o.Lease)
	expired := time.NewTimer(time.Until(ends))
	defer expired.Stop()
	for {
		select {
		case <-done:
			return
		case <-expired.C:
			c.mu.Lock()
			lost := !r.succeeded && !r.settling && !r.committed && !r.abandoned
			if lost {
				r.abandoned, r.expired = true, true
			}
			c.mu.Unlock()
			if lost {
				log.Warn("lease given up: it could not be renewed for its whole length", "attempt", r.job.Attempt)
				r.cancel(errLost)
				return
			}
		case <-ticker.C:
			select {
			case <-done: // stopped as the tick came: no renewal after the stop
				return
			default:
			}
			sent := time.Now()
			c.mu.Lock()
			settled, abandoned := r.succeeded || r.committed, r.abandoned
			c.mu.Unlock()
			if abandoned {
				return // given back by Stop, its handler still ending: renewed, it would wait a lease
			}
			limit := max(c.o.Lease/3, time.Second) // as any statement: one that is lost leaves time for the next
			if !settled {
				if !sent.Before(ends) {
					// A renewal that never answered ended with the lease: this tick and the timer are
					// both ready, and select took the tick.
					expired.Reset(0)
					continue
				}
				limit = min(limit, ends.Sub(sent))
			}
			tryCtx, cancel := context.WithTimeout(ctx, limit)
			kept, err := c.o.Queue.Extend(tryCtx, r.job.Claim, c.o.Lease)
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
			ends = sent.Add(c.o.Lease)
			expired.Reset(time.Until(ends))
		}
	}
}

func (c *Consumer) result(job ClaimedJob, err error) []Outgoing {
	if c.o.Result == nil {
		return nil
	}
	var out []Outgoing
	// A job whose result meets a bug ends without one: left unfinished, it would come back for ever.
	if bug := obs.Caught(func() error { out = c.o.Result(job, err); return nil }); bug != nil {
		obs.LogError(context.Background(), c.o.Logger, "the job ends without its result", bug, "queue", job.Queue, "jobId", job.ID)
		return nil
	}
	return out
}

// giveUp ends a job that will not be tried again, with its result: in the dead-letter queue, or
// without a letter when its sender sends another itself (Options.NoLetter). It gives the outcome to
// count, and whether the claim was still the current one.
func (c *Consumer) giveUp(ctx context.Context, job ClaimedJob, reason string, err error) (string, bool, error) {
	then := c.result(job, err)
	if len(then) > 0 && c.o.NoLetter != nil && c.o.NoLetter(job) {
		ok, qerr := c.o.Queue.Complete(ctx, job.Claim, then...)
		return "given_up", ok, qerr
	}
	ok, qerr := c.o.Queue.DeadLetter(ctx, job.Claim, reason, then...)
	return "dead_lettered", ok, qerr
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

// fail gives a failed job back with a backoff, or gives it up (giveUp). The reason stored with
// a dead letter keeps the error's text; logs only say its kind (docs/observability.md).
func (c *Consumer) fail(ctx context.Context, job ClaimedJob, kind string, log *slog.Logger, err error) {
	o := c.o
	endCtx, cancel := c.statement(ctx)
	defer cancel()
	if errors.Is(err, ErrBusy) {
		delay, ok := retry.AfterOf(err)
		if !ok || delay <= 0 {
			delay = DefaultBusyDelay
		}
		switch ok, qerr := o.Queue.Defer(endCtx, job.Claim, delay); {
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
	var panicked *obs.PanicError
	// A job sent by a database whose clock is ahead has just been sent.
	if age := max(time.Since(job.EnqueuedAt), 0); o.RetryFor > 0 && !retry.IsPermanent(err) && !errors.Is(err, errTimeout) && !errors.As(err, &panicked) &&
		!job.EnqueuedAt.IsZero() && age < o.RetryFor {
		delay := RetryDelayFor(err, age)
		switch ok, qerr := o.Queue.Defer(endCtx, job.Claim, delay); {
		case qerr != nil:
			obs.LogError(ctx, log, "could not give the failed job back", qerr)
		case ok:
			c.count(job, kind, "retried")
			obs.LogWarn(ctx, log, "job will be tried again", err, "sentSeconds", int(age.Seconds()), "delayMs", delay.Milliseconds())
		}
		return
	}
	if retry.IsPermanent(err) || job.Attempt >= o.MaxAttempts {
		reason := err.Error()
		if !retry.IsPermanent(err) {
			reason = fmt.Sprintf("%d attempts, the last failed: %v", job.Attempt, err)
		}
		outcome, ok, qerr := c.giveUp(endCtx, job, reason, err)
		switch {
		case qerr != nil:
			obs.LogError(ctx, log, "could not give the failed job back", qerr)
		case ok:
			c.count(job, kind, outcome)
			obs.LogError(ctx, log, "job given up on", err, "attempt", job.Attempt, "permanent", retry.IsPermanent(err))
		}
		return
	}
	delay := o.Backoff(job.Attempt)
	ok, qerr := o.Queue.Release(endCtx, job.Claim, delay)
	switch {
	case qerr != nil:
		obs.LogError(ctx, log, "could not give the failed job back", qerr)
	case ok:
		c.count(job, kind, "retried")
		obs.LogWarn(ctx, log, "job will be tried again", err, "attempt", job.Attempt, "delayMs", delay.Milliseconds())
	}
}

// CommitGrace is the time Stop gives, past its grace, to the jobs at a step that cannot be undone
// (NoReturn, internal/commit): what has left is not given up because its answer was not awaited.
const CommitGrace = 4 * time.Second

// How long Stop waits besides, whatever the database does: for a claim under way, whose jobs are then
// given back rather than left to their lease; for the jobs it gives back, all at once; and for those
// past NoReturn that it cancelled after CommitGrace. With the grace, it ends within the
// stop_grace_period of compose.yaml (20 s).
const (
	stopClaim   = time.Second
	stopRelease = time.Second
	endingGrace = 3 * time.Second
)

// settle takes the end of a job from Stop; false when Stop has given the job back already.
func (c *Consumer) settle(r *run) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	r.settling = !r.abandoned
	return r.settling
}

// outcome is what became of a run that Stop no longer waits for.
type outcome int

const (
	lost       outcome = iota // another replica has the job, or its lease will give it one
	finished                  // it ended meanwhile
	released                  // cancelled, and given back
	completing                // done, or given up, and its statement still failing
	ending                    // past NoReturn: cancelled, and the answer of its handler ends the job
	left                      // cancelled, and the database did not take it back: its lease ends
)

// giveBack ends a run the consumer stops waiting for. The job is given back as if it had not been
// claimed, and so never given up for the stop, even on its last attempt; but for one that may have
// reached its destination (unanswered), whose attempt was made and counts.
func (c *Consumer) giveBack(r *run, unanswered bool) outcome {
	select {
	case <-r.done:
		return finished
	default:
	}
	c.mu.Lock()
	already, succeeded, settling, committed, quiet := r.abandoned, r.succeeded, r.settling, r.committed, r.quiet
	if r.expired && succeeded {
		already = false // done as its lease ended: it is being completed, not lost
	}
	if !succeeded && !settling && !committed {
		r.abandoned = true
	}
	c.mu.Unlock()
	// Bounded: a database that does not answer must not hold the stop. The lease ends by itself.
	ctx, cancel := context.WithTimeout(context.Background(), stopRelease)
	defer cancel()
	switch {
	case already:
		return lost
	case succeeded:
		return completing // given back, it would run again at once
	case settling:
		select {
		case <-r.done:
			return finished
		case <-ctx.Done():
			return completing
		}
	}
	r.cancel(errStopping)
	if committed {
		return ending
	}
	giveBack := c.o.Queue.Defer
	if unanswered || !within(ctx, quiet) {
		giveBack = c.o.Queue.Release // the next claim has another attempt: nothing late can touch it
	}
	switch ok, err := giveBack(ctx, r.job.Claim, 0); {
	case err != nil:
		obs.LogWarn(ctx, c.o.Logger, "could not give back a running job: it waits for the end of its lease", err,
			"queue", r.job.Queue, "jobId", r.job.ID)
		return left
	case ok:
		return released
	}
	return lost
}

// within runs wait, when there is one, and reports whether it ended before ctx.
func within(ctx context.Context, wait func()) bool {
	if wait == nil {
		return true
	}
	done := make(chan struct{})
	go func() { wait(); close(done) }()
	select {
	case <-done:
		return true
	case <-ctx.Done():
		return false
	}
}

// Stop stops taking jobs, lets the running ones finish for grace (8 s when zero), and those that
// wait for the answer of their destination for CommitGrace more. Then it cancels the others and
// gives them back, ready at once, so that another replica takes them now rather than when their
// lease runs out. Those past NoReturn are never given back: cancelled, they end by the answer of
// their handler. Whatever the database does, it returns within these times.
func (c *Consumer) Stop(grace time.Duration) StopReport {
	if grace == 0 {
		grace = 8 * time.Second
	}
	c.mu.Lock()
	started := c.started
	select {
	case <-c.stop:
	default:
		close(c.stop)
	}
	c.mu.Unlock()
	deadline := time.NewTimer(grace) // from now: a claim under way takes its time from it
	defer deadline.Stop()
	if started {
		patience := time.AfterFunc(min(stopClaim, grace), c.endClaims)
		<-c.loop
		patience.Stop()
	}
	c.endClaims()
	c.mu.Lock()
	runs := make([]*run, 0, len(c.running))
	for r := range c.running {
		runs = append(runs, r)
	}
	c.mu.Unlock()

	over := false
	for _, r := range runs {
		if over {
			break
		}
		select {
		case <-r.done:
		case <-deadline.C:
			over = true
		}
	}
	// From here no file leaves any more: what has not sent its own is cancelled, and given back. All
	// at once: the time a database takes to answer is not theirs to add up.
	var report StopReport
	var counting sync.Mutex
	var giving sync.WaitGroup
	var late []*run // past NoReturn
	give := func(r *run, unanswered bool) {
		giving.Go(func() {
			what := c.giveBack(r, unanswered)
			counting.Lock()
			defer counting.Unlock()
			switch what {
			case finished:
				report.Finished++
			case released:
				report.Released++
			case completing:
				report.Completing++
			case left:
				report.Left++
			case ending:
				late = append(late, r)
			}
		})
	}
	type leaving struct {
		*run
		idle <-chan struct{}
	}
	var waiting []leaving
	for _, r := range runs {
		idle := r.steps.Close()
		select {
		case <-idle:
			give(r, false)
		default:
			waiting = append(waiting, leaving{r, idle})
		}
	}
	// What has is waited for, and ended as soon as its destination has answered: it is done, or it
	// is given back, without the wait before its next try.
	last := time.NewTimer(CommitGrace)
	defer last.Stop()
	over = false
	for _, r := range waiting {
		for more := !over; more; {
			select {
			case <-r.done:
				more = false
			case <-r.idle:
				r.cancel(errStopping)
				r.idle = nil
			case <-last.C:
				over, more = true, false
			}
		}
		give(r.run, r.idle != nil)
	}
	giving.Wait()
	ended := time.NewTimer(endingGrace)
	defer ended.Stop()
	over = false
	for _, r := range late {
		if !over {
			select {
			case <-r.done:
			case <-ended.C:
				over = true
			}
		}
		select {
		case <-r.done:
			report.Finished++
		default:
			report.Completing++
		}
	}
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
