package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// unreliable is a queue whose Complete fails, as during a restart of PostgreSQL: the
// first `failures` calls, or every call while `down` is set. Its renewals can be lost.
type unreliable struct {
	*Memory
	failures  atomic.Int32
	down      atomic.Bool
	completes atomic.Int32
	lost      atomic.Bool
}

func (u *unreliable) Complete(ctx context.Context, c Claim, then ...Outgoing) (bool, error) {
	u.completes.Add(1)
	if u.down.Load() || u.failures.Add(-1) >= 0 {
		return false, errors.New("connection reset by peer")
	}
	return u.Memory.Complete(ctx, c, then...)
}

func (u *unreliable) Commit(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	if u.lost.Load() {
		return false, nil
	}
	return u.Memory.Commit(ctx, c, lease)
}

func (u *unreliable) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	if u.lost.Load() {
		return false, nil
	}
	return u.Memory.Extend(ctx, c, lease)
}

func fastCompletion(o *Options) {
	o.Lease = time.Minute // no claim runs out during a test: a job sent twice is the consumer's doing
	o.Heartbeat = 10 * time.Millisecond
	o.CompleteRetry = 5 * time.Millisecond
	o.Result = func(ClaimedJob, error) []Outgoing {
		return []Outgoing{{Queue: "results", Message: json.RawMessage(`{"outcome":"delivered"}`)}}
	}
}

// #428: a delivery whose completion fails is completed with the same claim once the
// database answers again, not left to its lease and sent a second time.
func TestConsumerCompletesADeliveredJobAgainWithTheSameClaim(t *testing.T) {
	q := &unreliable{Memory: &Memory{}}
	q.failures.Store(3)
	send(t, q, `{}`)
	var runs atomic.Int32
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error {
		runs.Add(1)
		return nil
	}, fastCompletion)
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job completed", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return s.Depth == 0 && s.InFlight == 0
	})
	if runs.Load() != 1 || q.completes.Load() != 4 {
		t.Fatalf("handler ran %d times, Complete called %d times; want 1 and 4", runs.Load(), q.completes.Load())
	}
	if results, _ := q.Stats(t.Context(), "results"); results.Depth != 1 {
		t.Fatalf("%d results sent, want exactly 1", results.Depth)
	}
	if len(q.Dead("deliver")) != 0 {
		t.Fatal("a delivered job was dead-lettered")
	}
}

// logged is a logger whose lines a test can wait for.
func logged(buf *safeBuffer) func(*Options) {
	return func(o *Options) {
		fastCompletion(o)
		o.Logger = slog.New(slog.NewJSONHandler(buf, nil))
	}
}

// The retries end when the claim is lost: another replica has the job, and it is its turn.
func TestConsumerStopsCompletingWhenTheClaimIsLost(t *testing.T) {
	q := &unreliable{Memory: &Memory{}}
	q.down.Store(true)
	defer q.down.Store(false)
	send(t, q, `{}`)
	var buf safeBuffer
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { return nil }, logged(&buf))
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "a few completion attempts", func() bool { return q.completes.Load() >= 3 })
	q.lost.Store(true)
	eventually(t, "the completion given up", func() bool {
		return strings.Contains(buf.String(), "job done but not completed, and its lease is lost")
	})
	before := q.completes.Load()
	time.Sleep(50 * time.Millisecond)
	if after := q.completes.Load(); after != before {
		t.Fatalf("Complete called %d more times after the claim was lost", after-before)
	}
}

// A stopping consumer does not give back a job it delivered and could not complete yet: the job
// would be sent again at once by another replica. It is left to its lease, and the completion
// gives up once Stop has returned.
func TestStopDoesNotGiveBackADeliveredJob(t *testing.T) {
	q := &unreliable{Memory: &Memory{}}
	q.down.Store(true)
	defer q.down.Store(false)
	send(t, q, `{}`)
	var buf safeBuffer
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { return nil }, logged(&buf))
	c.Start()
	eventually(t, "a completion attempt", func() bool { return q.completes.Load() >= 1 })
	report := c.Stop(50 * time.Millisecond)
	if report.Released != 0 || report.Completing != 1 {
		t.Fatalf("report %+v, want the delivered job left to its lease", report)
	}
	if jobs, _ := q.Claim(t.Context(), "deliver", 5, time.Second); len(jobs) != 0 {
		t.Fatalf("the delivered job is ready again: %+v", jobs)
	}
	eventually(t, "the completion given up", func() bool {
		return strings.Contains(buf.String(), "job done but not completed, and the consumer has stopped")
	})
}

// Without a heartbeat nothing keeps the lease: the completion is tried until the lease it was
// claimed with runs out, not for ever.
func TestCompletionWithoutAHeartbeatEndsWithTheLease(t *testing.T) {
	q := &unreliable{Memory: &Memory{}}
	q.down.Store(true)
	defer q.down.Store(false)
	send(t, q, `{}`)
	var buf safeBuffer
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { return nil }, func(o *Options) {
		logged(&buf)(o)
		o.Heartbeat = -1
		o.Lease = 100 * time.Millisecond
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the completion given up", func() bool {
		return strings.Contains(buf.String(), "job done but not completed, and its lease has run out")
	})
}
