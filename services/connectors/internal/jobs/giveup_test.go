package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// What a consumer does when it cannot tell whether a job is still its own, or cannot give it
// up: nothing may be run by two replicas for long, nor disappear (#610).

// outage is a queue whose renewals or dead letters fail while the database is away.
type outage struct {
	*Memory
	renewalsFail  atomic.Bool
	renewalsHang  atomic.Bool
	renewals      atomic.Int32
	deadFailures  atomic.Int32 // that many DeadLetter calls fail
	completesFail atomic.Bool
}

var errAway = errors.New("connection reset by peer")

func (o *outage) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	o.renewals.Add(1)
	if o.renewalsHang.Load() {
		<-ctx.Done()
		return false, ctx.Err()
	}
	if o.renewalsFail.Load() {
		return false, errAway
	}
	return o.Memory.Extend(ctx, c, lease)
}

func (o *outage) Complete(ctx context.Context, c Claim, then ...Outgoing) (bool, error) {
	if o.completesFail.Load() {
		return false, errAway
	}
	return o.Memory.Complete(ctx, c, then...)
}

func (o *outage) DeadLetter(ctx context.Context, c Claim, reason string, then ...Outgoing) (bool, error) {
	if o.deadFailures.Add(-1) >= 0 {
		return false, errAway
	}
	return o.Memory.DeadLetter(ctx, c, reason, then...)
}

// oneResult queues, with the end of each job, whether it was done and what it was given up for.
func oneResult(o *Options) {
	o.Result = func(_ ClaimedJob, err error) []Outgoing {
		outcome := "delivered"
		switch {
		case errors.Is(err, ErrPoison):
			outcome = "poison"
		case err != nil:
			outcome = "failed"
		}
		return []Outgoing{{Queue: "results", Message: json.RawMessage(`"` + outcome + `"`)}}
	}
}

func results(t *testing.T, q Queue) []string {
	t.Helper()
	claimed, err := q.Claim(t.Context(), "results", 10, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]string, 0, len(claimed))
	for _, j := range claimed {
		out = append(out, strings.Trim(string(j.Message), `"`))
	}
	return out
}

// Once no renewal has succeeded for a whole lease, another replica may have the job: the handler
// is stopped, as the TypeScript queue stops its own after HEARTBEAT_TRIES failures, instead of
// sending the file next to the other one.
func TestConsumerStopsAHandlerWhoseLeaseCouldNotBeRenewed(t *testing.T) {
	const lease = time.Second
	for name, down := range map[string]func(*outage){
		"the renewals fail":            func(q *outage) { q.renewalsFail.Store(true) },
		"the database stops answering": func(q *outage) { q.renewalsHang.Store(true) },
	} {
		t.Run(name, func(t *testing.T) {
			q := &outage{Memory: &Memory{}}
			down(q)
			send(t, q, `{}`)
			var runs atomic.Int32
			stopped := make(chan time.Duration, 1)
			cause := make(chan error, 1)
			c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
				if runs.Add(1) > 1 {
					return nil // the job taken again, once the database answers
				}
				started := time.Now()
				<-ctx.Done()
				stopped <- time.Since(started)
				cause <- context.Cause(ctx)
				q.renewalsFail.Store(false)
				q.renewalsHang.Store(false)
				return ctx.Err()
			}, func(o *Options) { o.Lease, o.Heartbeat = lease, lease/6 })
			c.Start()
			defer c.Stop(time.Second)
			select {
			case after := <-stopped:
				if after < lease/2 { // the lease counts from the claim, a little before
					t.Errorf("stopped after %v: a blip shorter than the lease of %v must not stop a delivery", after, lease)
				}
				if err := <-cause; !errors.Is(err, errLost) {
					t.Errorf("stopped with %v, want the lease lost", err)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("the handler kept running long after the end of its lease")
			}
			eventually(t, "the job run again and completed", func() bool {
				s, _ := q.Stats(t.Context(), "deliver")
				return runs.Load() == 2 && s.Depth == 0 && s.InFlight == 0
			})
		})
	}
}

// hanging is a queue whose first renewal of each job, or every one, never answers: its connection
// is lost, or the database is away.
type hanging struct {
	*Memory
	always bool
	mu     sync.Mutex
	asked  map[string]int // renewals, by job
}

func (q *hanging) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	q.mu.Lock()
	q.asked[c.ID]++
	first := q.asked[c.ID] == 1
	q.mu.Unlock()
	if q.always || first {
		<-ctx.Done()
		return false, ctx.Err()
	}
	return q.Memory.Extend(ctx, c, lease)
}

// A renewal that never answers ends with the lease, and nothing more is asked for then: the
// handler is stopped there, and not a heartbeat later, when another replica may send the file too.
// Many jobs, as the end of the renewal and of the lease come at the same moment.
func TestConsumerStopsEveryHandlerAtTheEndOfItsLease(t *testing.T) {
	const jobs, lease = 40, 1500 * time.Millisecond
	q := &hanging{Memory: &Memory{}, always: true, asked: map[string]int{}}
	for range jobs {
		send(t, q, `{}`)
	}
	var stopped atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, jc JobContext) error {
		if jc.Attempt == 1 {
			<-ctx.Done()
			stopped.Add(1)
		}
		return ctx.Err()
	}, func(o *Options) { o.Concurrency, o.Lease, o.Heartbeat = jobs, lease, lease/3 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "every handler stopped", func() bool { return stopped.Load() == jobs })
	q.mu.Lock()
	defer q.mu.Unlock()
	for id, asked := range q.asked {
		if asked != 1 { // asked at a third of the lease, for as long as the lease had left
			t.Errorf("job %s: %d renewals asked for, want one: its handler went on past its lease", id, asked)
		}
	}
}

// One renewal lost with its connection, by a database that answers the next ones, stops nothing.
func TestConsumerRenewsAgainAfterARenewalThatNeverAnswered(t *testing.T) {
	const jobs, lease = 40, 3 * time.Second
	q := &hanging{Memory: &Memory{}, asked: map[string]int{}}
	for range jobs {
		send(t, q, `{}`)
	}
	var runs, cancelled atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		runs.Add(1)
		select {
		case <-ctx.Done():
			cancelled.Add(1)
		case <-time.After(lease * 5 / 4): // a delivery longer than the lease
		}
		return ctx.Err()
	}, func(o *Options) { o.Concurrency, o.Lease, o.Heartbeat = jobs, lease, lease/3 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "every delivery completed", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return s.Depth == 0 && s.InFlight == 0
	})
	if runs.Load() != jobs || cancelled.Load() != 0 {
		t.Fatalf("%d runs for %d jobs, %d cancelled; want each delivery once", runs.Load(), jobs, cancelled.Load())
	}
}

// Renewals that fail for less than the lease change nothing: each one that succeeds starts the
// count again.
func TestConsumerRidesOutABlipShorterThanItsLease(t *testing.T) {
	const lease = 2 * time.Second
	q := &outage{Memory: &Memory{}}
	send(t, q, `{}`)
	var runs atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		runs.Add(1)
		for range 4 { // four blips, longer than a lease together
			q.renewalsFail.Store(true)
			time.Sleep(lease * 3 / 10)
			q.renewalsFail.Store(false)
			before := q.renewals.Load()
			for q.renewals.Load() < before+2 && ctx.Err() == nil {
				time.Sleep(time.Millisecond)
			}
		}
		return ctx.Err()
	}, func(o *Options) { o.Lease, o.Heartbeat = lease, lease/100 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job completed", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return s.Depth == 0 && s.InFlight == 0
	})
	if runs.Load() != 1 {
		t.Fatalf("the handler ran %d times, want once: no blip lasted a lease", runs.Load())
	}
}

// A job delivered, whose completion and renewals fail for longer than the lease, is still
// completed with its claim once the database answers: given up, its file would be sent again.
func TestConsumerKeepsCompletingADeliveredJobPastItsLease(t *testing.T) {
	const lease = 500 * time.Millisecond
	q := &outage{Memory: &Memory{}}
	q.renewalsFail.Store(true)
	q.completesFail.Store(true)
	send(t, q, `{}`)
	var runs atomic.Int32
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { runs.Add(1); return nil },
		func(o *Options) {
			oneResult(o)
			o.Concurrency = 1 // this replica does not claim the job again itself
			o.Lease, o.Heartbeat, o.CompleteRetry = lease, lease/5, lease/10
		})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the delivery", func() bool { return runs.Load() == 1 })
	time.Sleep(3 * lease)
	if runs.Load() != 1 || c.Running() != 1 {
		t.Fatalf("ran %d times, %d running: the delivered job was given up", runs.Load(), c.Running())
	}
	q.completesFail.Store(false)
	eventually(t, "the job completed", func() bool { return c.Running() == 0 })
	if got := results(t, q); len(got) != 1 || got[0] != "delivered" || runs.Load() != 1 {
		t.Fatalf("results %v after %d runs, want one delivery", got, runs.Load())
	}
}

// A job past NoReturn is run by nobody else: stopping its handler when its lease cannot be renewed
// would only lose the answer it waits for, and fail a mail that the relay is about to take. Its
// lease is renewed again once the database answers.
func TestConsumerKeepsAJobPastNoReturnWhoseLeaseCouldNotBeRenewed(t *testing.T) {
	const lease = 300 * time.Millisecond
	for name, down := range map[string]func(*outage, bool){
		"the renewals fail":            func(q *outage, away bool) { q.renewalsFail.Store(away) },
		"the database stops answering": func(q *outage, away bool) { q.renewalsHang.Store(away) },
	} {
		t.Run(name, func(t *testing.T) {
			q := &outage{Memory: &Memory{}}
			send(t, q, `{}`)
			var runs atomic.Int32
			var past atomic.Bool
			answer := make(chan struct{})
			c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
				runs.Add(1)
				if err := NoReturn(ctx); err != nil {
					return err
				}
				down(q, true)
				past.Store(true)
				select {
				case <-answer:
					return nil
				case <-ctx.Done():
					return context.Cause(ctx)
				}
			}, func(o *Options) {
				oneResult(o)
				o.Concurrency = 1 // this replica does not claim the job again itself
				o.Lease, o.Heartbeat = lease, lease/6
			})
			c.Start()
			defer c.Stop(time.Second)
			eventually(t, "the point of no return", past.Load)
			time.Sleep(3 * lease)
			if s, _ := q.Stats(t.Context(), "deliver"); s.InFlight != 0 {
				t.Fatalf("queue %+v: the lease has not run out, so this test shows nothing", s)
			}
			down(q, false)
			eventually(t, "the lease renewed again", func() bool {
				s, _ := q.Stats(t.Context(), "deliver")
				return s.InFlight == 1
			})
			close(answer)
			eventually(t, "the job ended", func() bool { return c.Running() == 0 })
			if got := results(t, q); runs.Load() != 1 || len(got) != 1 || got[0] != "delivered" {
				t.Fatalf("%d runs, results %v; want one delivery", runs.Load(), got)
			}
		})
	}
}

// A job that Stop gives back is ready at once for another replica, however long its handler takes to
// end: a renewal that came after would hide it for a whole lease.
func TestConsumerDoesNotRenewAJobItGaveBack(t *testing.T) {
	q := &outage{Memory: &Memory{}}
	send(t, q, `{}`)
	var running atomic.Bool
	end := make(chan struct{})
	defer close(end)
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		running.Store(true)
		<-ctx.Done()
		<-end // a partner's server that is slow to let go
		return ctx.Err()
	}, func(o *Options) { o.Lease, o.Heartbeat = time.Minute, 10*time.Millisecond })
	c.Start()
	eventually(t, "the job running", running.Load)
	if report := c.Stop(time.Millisecond); report != (StopReport{Released: 1}) {
		t.Fatalf("report %+v, want the job given back", report)
	}
	time.Sleep(100 * time.Millisecond) // ten heartbeats
	if s, _ := q.Stats(t.Context(), "deliver"); s.Depth != 1 {
		t.Fatalf("queue %+v: the job given back is hidden again", s)
	}
}

// A delivery that ends well as its lease is given up (its answer was on its way) is completed with
// its claim when nobody else took it, instead of being sent a second time.
func TestConsumerCompletesADeliveryThatEndedAsItsLeaseDid(t *testing.T) {
	q := &outage{Memory: &Memory{}}
	q.renewalsFail.Store(true)
	send(t, q, `{}`)
	var runs atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		runs.Add(1)
		<-ctx.Done() // the lease is given up, and the partner had answered
		return nil
	}, func(o *Options) {
		oneResult(o)
		o.Concurrency = 1
		o.Lease, o.Heartbeat = 200*time.Millisecond, 50*time.Millisecond
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the completion", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return s.Depth == 0 && s.InFlight == 0
	})
	if got := results(t, q); runs.Load() != 1 || len(got) != 1 || got[0] != "delivered" {
		t.Fatalf("%d runs, results %v; want one delivery", runs.Load(), got)
	}
}

// claimsOf makes n workers die holding the only job of the queue.
func claimsOf(t *testing.T, q Queue, clk *clock, n int) {
	t.Helper()
	for range n {
		if claimed, err := q.Claim(t.Context(), "deliver", 1, time.Second); err != nil || len(claimed) != 1 {
			t.Fatalf("claimed %d jobs, %v", len(claimed), err)
		}
		clk.Add(2 * time.Second)
	}
}

// A job that keeps stopping its worker fails its message: its dead letter carries a result.
func TestConsumerSendsAResultForAJobThatKeepsStoppingItsWorker(t *testing.T) {
	clk := &clock{now: time.Unix(1_700_000_000, 0)}
	q := &Memory{Now: clk.Now}
	send(t, q, `{}`)
	claimsOf(t, q, clk, 3)
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { t.Error("the handler ran"); return nil },
		func(o *Options) { oneResult(o); o.MaxAttempts = 3; o.Heartbeat = -1 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the dead letter", func() bool { return len(q.Dead("deliver")) == 1 })
	if got := results(t, q); len(got) != 1 || got[0] != "poison" {
		t.Fatalf("results %v, want one for the job given up", got)
	}
}

// A dead letter that cannot be written is said, and the job is not lost: it comes back at the
// end of its lease, and is given up then, with one result in all.
func TestConsumerTriesAgainToGiveUpAJob(t *testing.T) {
	for name, tc := range map[string]struct {
		deaths  int // workers that died holding the job before this one
		logged  string
		outcome string
	}{
		"that keeps stopping its worker": {3, "could not give up on a job that keeps stopping its worker", "poison"},
		// The job that failed its last attempt comes back once more than MaxAttempts.
		"that ran out of attempts": {2, "could not give the failed job back", "poison"},
	} {
		t.Run(name, func(t *testing.T) {
			clk := &clock{now: time.Unix(1_700_000_000, 0)}
			q := &outage{Memory: &Memory{Now: clk.Now}}
			q.deadFailures.Store(1)
			send(t, q, `{}`)
			claimsOf(t, q, clk, tc.deaths)
			var buf safeBuffer
			c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { return errors.New("partner down") },
				func(o *Options) {
					oneResult(o)
					o.MaxAttempts, o.Heartbeat = 3, -1
					o.Logger = slog.New(slog.NewJSONHandler(&buf, nil))
				})
			c.Start()
			defer c.Stop(time.Second)
			eventually(t, "the failure said", func() bool { return strings.Contains(buf.String(), tc.logged) })
			if got := len(q.Dead("deliver")); got != 0 {
				t.Fatalf("%d dead letters while none could be written", got)
			}
			clk.Add(time.Second) // the end of the lease
			eventually(t, "the dead letter", func() bool { return len(q.Dead("deliver")) == 1 })
			if got := results(t, q); len(got) != 1 || got[0] != tc.outcome {
				t.Fatalf("results %v, want one %s", got, tc.outcome)
			}
		})
	}
}
