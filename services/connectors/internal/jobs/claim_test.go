package jobs

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// claiming is a queue whose claims fail, or hang, as those of a database that is down.
type claiming struct {
	*Memory
	fails, hangs atomic.Bool
	claims       atomic.Int32
}

func (q *claiming) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	q.claims.Add(1)
	if q.hangs.Load() {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	if q.fails.Load() {
		return nil, errors.New("connection refused")
	}
	return q.Memory.Claim(ctx, queue, limit, lease)
}

func TestClaimBackoffGrowsAndIsBounded(t *testing.T) {
	poll := 500 * time.Millisecond
	for failures, want := range map[int]time.Duration{1: poll, 2: 2 * poll, 4: 8 * poll, 6: maxClaimBackoff, 1000: maxClaimBackoff} {
		for range 50 {
			if d := claimBackoff(poll, failures); d < want || d > want+want/2 {
				t.Fatalf("after %d failures: %v, want %v to %v", failures, d, want, want+want/2)
			}
		}
	}
}

// A queue that cannot be read is asked less and less often, said as often, and taken from again by
// itself once it answers.
func TestConsumerOutlastsAQueueThatCannotBeRead(t *testing.T) {
	q := &claiming{Memory: &Memory{}}
	q.fails.Store(true)
	send(t, q, `{}`)
	var ran atomic.Int32
	var buf safeBuffer
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { ran.Add(1); return nil }, func(o *Options) {
		o.Poll = 10 * time.Millisecond
		o.Logger = slog.New(slog.NewJSONHandler(&buf, nil))
	})
	c.Start()
	defer c.Stop(time.Second)
	time.Sleep(300 * time.Millisecond)
	// At the poll's pace, 30 claims; backing off from 10 ms, 10+20+40+80+160: six at most.
	if n := q.claims.Load(); n > 6 {
		t.Errorf("%d claims in 300 ms of a queue that fails", n)
	}
	if !strings.Contains(buf.String(), `"msg":"could not claim jobs"`) {
		t.Errorf("the failure is not said: %s", buf.String())
	}
	q.fails.Store(false)
	eventually(t, "the job once the queue answers", func() bool { return ran.Load() == 1 })
}

// A claim that hangs does not keep the service from stopping, nor its running jobs from finishing.
func TestStopDoesNotWaitForAClaimThatHangs(t *testing.T) {
	q := &claiming{Memory: &Memory{}}
	send(t, q, `{}`)
	started, finish := make(chan struct{}), make(chan struct{})
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error {
		q.hangs.Store(true)
		close(started)
		<-finish
		return nil
	}, func(o *Options) { o.Lease = time.Minute })
	c.Start()
	<-started
	eventually(t, "a claim that hangs", func() bool { return q.claims.Load() >= 2 })
	time.AfterFunc(600*time.Millisecond, func() { close(finish) })
	before := time.Now()
	report := c.Stop(2 * time.Second)
	if took := time.Since(before); took > 1900*time.Millisecond {
		t.Errorf("Stop took %v", took)
	}
	if report.Finished != 1 || report.Released != 0 {
		t.Errorf("report %+v, want the running job finished", report)
	}
}
