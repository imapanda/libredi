package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"regexp"
	"sync"
	"time"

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
	Logger  *slog.Logger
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
}

// Consumer takes jobs from queues and runs them.
type Consumer struct {
	o       Options
	m       *jobMetrics
	mu      sync.Mutex
	running map[*run]struct{}
	slot    chan struct{} // a job finished, or stop: the loop looks again
	stop    chan struct{}
	loop    chan struct{} // closed when the loop has exited
	started bool
}

type run struct {
	job       ClaimedJob
	cancel    context.CancelCauseFunc
	done      chan struct{}
	abandoned bool // given back or lost: nothing more is done to the job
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
		stop: make(chan struct{}), loop: make(chan struct{})}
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

func (c *Consumer) takeJobs() {
	defer close(c.loop)
	ctx := context.Background()
	for !c.stopping() {
		claimed := 0
		for _, q := range c.o.Queues {
			free := c.o.Concurrency - c.Running()
			if free <= 0 || c.stopping() {
				break
			}
			jobs, err := c.o.Queue.Claim(ctx, q, free, c.o.Lease)
			if err != nil {
				obs.LogError(ctx, c.o.Logger, "could not claim jobs", err, "queue", q)
				continue
			}
			for _, job := range jobs {
				claimed++
				if c.stopping() {
					// Handed over while stopping: straight back, unrun.
					_, _ = c.o.Queue.Release(ctx, job.Claim, 0)
					continue
				}
				c.launch(job)
			}
		}
		if claimed > 0 && c.Running() < c.o.Concurrency {
			continue
		}
		timer := time.NewTimer(c.o.Poll)
		select {
		case <-c.stop:
		case <-c.slot:
		case <-timer.C:
		}
		timer.Stop()
	}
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
	// The heartbeat stops before the job is completed, given back or deferred: no renewal of
	// this claim may come after it (a deferred job's next claim has the same attempt).
	stopHeartbeat := func() {}
	if o.Heartbeat > 0 {
		hbDone := make(chan struct{})
		stopHeartbeat = sync.OnceFunc(func() { close(hbDone) })
		defer stopHeartbeat()
		go c.heartbeat(bg, r, hbDone, log)
	}
	started := time.Now()
	result := make(chan error, 1)
	go func() {
		result <- o.Handler(ctx, job, JobContext{Attempt: job.Attempt, LastAttempt: job.Attempt >= o.MaxAttempts})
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
	c.mu.Lock()
	abandoned := r.abandoned
	c.mu.Unlock()
	if abandoned {
		return
	}
	stopHeartbeat()
	if err == nil {
		if ok, qerr := o.Queue.Complete(bg, job.Claim, c.result(job, nil)...); qerr != nil {
			obs.LogError(bg, log, "could not complete the job: its lease will run out", qerr)
		} else if !ok {
			log.Warn("job finished after its lease was lost", "attempt", job.Attempt)
		} else {
			c.count(job, kind, "succeeded")
			log.Info("job done", "attempt", job.Attempt, "durationMs", time.Since(started).Milliseconds())
		}
		return
	}
	c.fail(bg, job, kind, log, err)
}

func (c *Consumer) heartbeat(ctx context.Context, r *run, done <-chan struct{}, log *slog.Logger) {
	ticker := time.NewTicker(c.o.Heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			kept, err := c.o.Queue.Extend(ctx, r.job.Claim, c.o.Lease)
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
	return c.o.Result(job, err)
}

// ErrBusy is what a handler returns, wrapped, when it could not start the job yet (its
// endpoint has all the deliveries it may take at once): the job is deferred, its attempt not
// counted, for the wait in retry.After, or DefaultBusyDelay.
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
// them now rather than when their lease runs out.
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
	if started {
		<-c.loop
	}
	c.mu.Lock()
	runs := make([]*run, 0, len(c.running))
	for r := range c.running {
		runs = append(runs, r)
	}
	c.mu.Unlock()

	deadline := time.NewTimer(grace)
	defer deadline.Stop()
	for _, r := range runs {
		select {
		case <-r.done:
			continue
		case <-deadline.C:
		}
		break
	}
	var report StopReport
	for _, r := range runs {
		select {
		case <-r.done:
			report.Finished++
			continue
		default:
		}
		c.mu.Lock()
		already := r.abandoned
		r.abandoned = true
		c.mu.Unlock()
		if already {
			continue // its lease was lost: another replica has it
		}
		r.cancel(errStopping)
		if ok, _ := c.o.Queue.Release(context.Background(), r.job.Claim, 0); ok {
			report.Released++
		}
	}
	return report
}
