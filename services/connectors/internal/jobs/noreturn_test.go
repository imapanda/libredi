package jobs

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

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
		case <-time.After(300 * time.Millisecond): // well past the timeout
			return nil
		}
	}, func(o *Options) {
		got.option(o)
		o.Timeout = 50 * time.Millisecond
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job ended", func() bool { return len(got.all()) > 0 })
	if errs := got.all(); len(errs) != 1 || errs[0] != nil || runs.Load() != 1 {
		t.Fatalf("results %v after %d runs, want one success", errs, runs.Load())
	}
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
