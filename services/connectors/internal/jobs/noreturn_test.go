package jobs

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/commit"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

var errUnknown = errors.New("sent, and no answer")

// outcomes collects the results of the jobs that ended.
type outcomes struct {
	mu   sync.Mutex
	errs []error
}

func (o *outcomes) option(opts *Options) {
	opts.Lease, opts.Heartbeat = time.Minute, 10*time.Millisecond
	opts.Result = func(_ ClaimedJob, err error) []Outgoing {
		o.mu.Lock()
		defer o.mu.Unlock()
		o.errs = append(o.errs, err)
		return nil
	}
}

func (o *outcomes) all() []error {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]error(nil), o.errs...)
}

// A job past NoReturn is not given back by Stop, which would do its step again elsewhere: its
// handler is cancelled, and what it answers ends the job.
func TestStopDoesNotGiveBackAJobPastNoReturn(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var got outcomes
	past := make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		if err := NoReturn(ctx); err != nil {
			return err
		}
		close(past)
		<-ctx.Done()
		return retry.Permanent(errUnknown)
	}, got.option)
	c.Start()
	<-past
	if report := c.Stop(time.Millisecond); report != (StopReport{Finished: 1}) {
		t.Fatalf("stop: %+v, want the job finished", report)
	}
	if errs := got.all(); len(errs) != 1 || !errors.Is(errs[0], errUnknown) {
		t.Fatalf("results %v, want the handler's answer", errs)
	}
	if s, _ := q.Stats(t.Context(), "deliver"); s.Depth != 0 || s.InFlight != 0 || len(q.Dead("deliver")) != 1 {
		t.Fatalf("queue %+v, %d dead letters; want the job ended, not offered again", s, len(q.Dead("deliver")))
	}
}

// The timeout of a job does not apply past NoReturn: the job would be tried again while its step
// may have been done.
func TestAJobPastNoReturnIsNotTriedAgainForItsTimeout(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var got outcomes
	var runs atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		runs.Add(1)
		if err := NoReturn(ctx); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return errors.New("cut short")
		case <-time.After(1500 * time.Millisecond): // well past the timeout
			return nil
		}
	}, func(o *Options) {
		got.option(o)
		o.Timeout = time.Second
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job ended", func() bool { return len(got.all()) > 0 })
	if errs := got.all(); len(errs) != 1 || errs[0] != nil || runs.Load() != 1 {
		t.Fatalf("results %v after %d runs, want one success", errs, runs.Load())
	}
}

// A job whose handler succeeds while Stop waits for it is completed as any other, and when the
// database does not answer, tried again at its pace, not in a loop.
func TestStopLetsAJobPastNoReturnComplete(t *testing.T) {
	q := &unreliable{Memory: &Memory{}}
	q.down.Store(true)
	send(t, q, `{}`)
	var got outcomes
	past := make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		err := NoReturn(ctx)
		close(past)
		<-ctx.Done()
		return err
	}, func(o *Options) {
		got.option(o)
		o.CompleteRetry = 100 * time.Millisecond
	})
	c.Start()
	<-past
	if report := c.Stop(time.Millisecond); report != (StopReport{Completing: 1}) {
		t.Fatalf("stop: %+v, want the job left to its lease", report)
	}
	// 100, 200, 400, 800, 1600 ms: a few in the 3 s of endingGrace.
	if n := q.completes.Load(); n < 2 || n > 10 {
		t.Fatalf("%d completions tried, want a few", n)
	}
}

// What an error quotes of a server's answer is kept as PostgreSQL can store it, or the job would
// never be given up on.
func TestTheReasonOfADeadLetterCanBeStored(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error {
		return retry.Permanent(errors.New("550 no\x00thing \xff" + strings.Repeat("é", maxReason)))
	}, nil)
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the dead letter", func() bool { return len(q.Dead("deliver")) == 1 })
	reason := q.Dead("deliver")[0].Reason
	if !utf8.ValidString(reason) || strings.Contains(reason, "\x00") || utf8.RuneCountInString(reason) != maxReason || !strings.HasPrefix(reason, "550 no") {
		t.Fatalf("a reason of %d bytes: %.40q", len(reason), reason)
	}
}

// A run that stops past NoReturn without an answer (a crash, a lease lost, a statement that fails)
// leaves a mark: the next claim ends the job without running it. An error that may pass takes the
// mark away, since the handler says the step was not done.
func TestAJobInterruptedPastNoReturnIsNotRunAgain(t *testing.T) {
	// On the last of its attempts too: it says so, and not that the job keeps stopping its worker.
	for _, attempts := range []int{1, 5} {
		t.Run(fmt.Sprintf("attempt %d", attempts), func(t *testing.T) {
			q := &unreliable{Memory: &Memory{}}
			send(t, q, `{}`)
			for attempt := 1; attempt <= attempts; attempt++ {
				claimed, err := q.Claim(t.Context(), "deliver", 1, 0) // a replica that crashed: its lease is over
				if err != nil || len(claimed) != 1 || claimed[0].Attempt != attempt || claimed[0].Committed {
					t.Fatalf("%+v, %v", claimed, err)
				}
				end := q.Release
				if attempt == attempts {
					end = q.Commit
				}
				if ok, err := end(t.Context(), claimed[0].Claim, 0); !ok || err != nil {
					t.Fatalf("attempt %d: %v, %v", attempt, ok, err)
				}
			}
			send(t, q, `{"n":2}`)
			var got outcomes
			var runs atomic.Int32
			c := consumer(t, q, func(ctx context.Context, job ClaimedJob, _ JobContext) error {
				runs.Add(1)
				if err := NoReturn(ctx); err != nil {
					return err
				}
				if job.Attempt == 1 {
					return errors.New("451 try again")
				}
				return nil
			}, got.option)
			c.Start()
			defer c.Stop(time.Second)
			eventually(t, "both jobs ended", func() bool { return len(got.all()) == 2 })
			interrupted, done := 0, 0
			for _, err := range got.all() {
				if errors.Is(err, ErrInterrupted) {
					interrupted++
				} else if err == nil {
					done++
				}
			}
			if interrupted != 1 || done != 1 || runs.Load() != 2 || len(q.Dead("deliver")) != 1 {
				t.Fatalf("results %v after %d runs, %d dead letters; want one job interrupted and not run, the other done at its second run",
					got.all(), runs.Load(), len(q.Dead("deliver")))
			}
		})
	}
}

// A step refused for now, such as a mail answered 451 at its end, is taken again when its job is tried
// again for hours too (RetryFor).
func TestAJobPutOffPastNoReturnRunsAgain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		q := &Memory{}
		send(t, q, `{}`)
		var got outcomes
		runs := 0
		c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
			if err := NoReturn(ctx); err != nil {
				return err
			}
			if runs++; runs < 8 { // more than MaxAttempts
				return errors.New("451 try again")
			}
			return nil
		}, func(o *Options) { got.option(o); o.RetryFor = 24 * time.Hour })
		c.Start()
		time.Sleep(time.Hour)
		c.Stop(time.Second)
		if results := got.all(); runs != 8 || len(results) != 1 || results[0] != nil || len(q.Dead("deliver")) != 0 {
			t.Errorf("%d runs, results %v, %d dead letters; want the job done at its eighth run", runs, results, len(q.Dead("deliver")))
		}
	})
}

// racing is a queue that gives the job back while the statement of Commit is on its way.
type racing struct {
	*Memory
	during func()
}

func (q *racing) Commit(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	q.during()
	return q.Memory.Commit(ctx, c, lease)
}

// A stop that falls while NoReturn marks the job leaves no mark on the job it gives back: its step was
// not taken, and the next claim runs it.
func TestNoReturnLeavesNoMarkOnAJobGivenBackMeanwhile(t *testing.T) {
	q := &racing{Memory: &Memory{}}
	send(t, q, `{}`)
	refused := make(chan error, 1)
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		err := NoReturn(ctx)
		refused <- err
		return err
	}, func(o *Options) { o.Lease, o.Heartbeat = time.Minute, -1 })
	q.during = func() { c.Stop(time.Millisecond) }
	c.Start()
	if err := <-refused; err == nil {
		t.Fatal("NoReturn let the handler go on")
	}
	again, err := q.Claim(t.Context(), "deliver", 1, time.Minute)
	if err != nil || len(again) != 1 || again[0].Committed {
		t.Fatalf("the next claim: %+v, %v; want the job, without a mark", again, err)
	}
}

// A handler may ask for more time than the timeout of its jobs, or for less.
func TestAllowReplacesTheTimeoutOfAJob(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var got outcomes
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		Allow(ctx, time.Minute)
		select {
		case <-ctx.Done():
			return errors.New("cut short")
		case <-time.After(1500 * time.Millisecond):
			return nil
		}
	}, func(o *Options) {
		got.option(o)
		o.Timeout = time.Second
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job ended", func() bool { return len(got.all()) > 0 })
	if errs := got.all(); len(errs) != 1 || errs[0] != nil {
		t.Fatalf("results %v, want one success", errs)
	}
	Allow(t.Context(), time.Minute) // outside a consumer: nothing
}

// NoReturn refuses once the job is no longer this consumer's: the step is not taken.
func TestNoReturnIsRefusedWhenTheJobIsLost(t *testing.T) {
	for name, lose := range map[string]func(*unreliable, *Consumer){
		"its lease is lost": func(q *unreliable, _ *Consumer) { q.lost.Store(true) },
		"it was given back": func(_ *unreliable, c *Consumer) { c.Stop(time.Millisecond) },
		"it timed out":      func(*unreliable, *Consumer) {}, // the handler waits for its context
	} {
		t.Run(name, func(t *testing.T) {
			q := &unreliable{Memory: &Memory{}}
			send(t, q, `{}`)
			ready, answer := make(chan struct{}, 9), make(chan error, 9)
			lost := make(chan struct{})
			c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
				ready <- struct{}{}
				if name == "it timed out" {
					<-ctx.Done()
				} else {
					<-lost
				}
				err := NoReturn(ctx)
				answer <- err
				return err
			}, func(o *Options) {
				// No heartbeat: NoReturn itself has to find the lease lost.
				o.Lease, o.Heartbeat, o.Timeout, o.MaxAttempts = time.Minute, -1, -1, 1
				if name == "it timed out" {
					o.Timeout = 20 * time.Millisecond
				}
			})
			c.Start()
			<-ready
			lose(q, c)
			close(lost)
			select {
			case err := <-answer:
				if err == nil {
					t.Fatal("NoReturn let the handler go on")
				}
			case <-time.After(10 * time.Second):
				t.Fatal("no answer")
			}
			c.Stop(time.Second)
		})
	}
	if err := NoReturn(t.Context()); err != nil {
		t.Fatalf("outside a consumer: %v", err)
	}
}

// A job past NoReturn has CommitGrace to hear its answer once the grace of the stop is over: the mail
// server that takes two seconds to say that it has the mail does not cost a person a question.
func TestStopWaitsForTheAnswerOfAJobPastNoReturn(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var got outcomes
	past, answer := make(chan struct{}), make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		if err := NoReturn(ctx); err != nil {
			return err
		}
		close(past)
		select {
		case <-answer:
			return nil
		case <-ctx.Done():
			return retry.Permanent(errUnknown)
		}
	}, got.option)
	c.Start()
	<-past
	stopped := make(chan StopReport)
	go func() { stopped <- c.Stop(time.Millisecond) }()
	// It answers once the grace is over: Stop has closed the steps, and waits.
	for closed := false; !closed; time.Sleep(time.Millisecond) {
		c.mu.Lock()
		for r := range c.running {
			_, err := commit.Begin(commit.With(t.Context(), &r.steps))
			closed = errors.Is(err, commit.ErrStopping)
		}
		c.mu.Unlock()
	}
	close(answer)
	if report := <-stopped; report != (StopReport{Finished: 1}) {
		t.Fatalf("stop: %+v, want the job finished", report)
	}
	if errs := got.all(); len(errs) != 1 || errs[0] != nil || len(q.Dead("deliver")) != 0 {
		t.Fatalf("results %v, want the job done", errs)
	}
}

// A bug past the point of no return says nothing of the step: it may have been taken. The job is given
// up with ErrInterrupted, as after a crash, and not run again.
func TestABugPastNoReturnDoesNotRunTheJobAgain(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var got outcomes
	var runs atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		runs.Add(1)
		if err := NoReturn(ctx); err != nil {
			return err
		}
		panic("the answer of the server")
	}, got.option)
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job given up", func() bool { return len(q.Dead("deliver")) == 1 })
	if errs := got.all(); runs.Load() != 1 || len(errs) != 1 || !errors.Is(errs[0], ErrInterrupted) {
		t.Fatalf("%d runs, results %v; want one run, and ErrInterrupted", runs.Load(), errs)
	}
}
