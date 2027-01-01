package jobs

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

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
	q := &unreliable{Memory: &Memory{}}
	send(t, q, `{}`)
	claimed, err := q.Claim(t.Context(), "deliver", 1, 0) // a replica that crashed: its lease is over
	if err != nil || len(claimed) != 1 || claimed[0].Committed {
		t.Fatalf("%+v, %v", claimed, err)
	}
	if ok, err := q.Commit(t.Context(), claimed[0].Claim, 0); !ok || err != nil {
		t.Fatalf("commit: %v, %v", ok, err)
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
