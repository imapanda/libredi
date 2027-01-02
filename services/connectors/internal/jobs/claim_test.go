package jobs

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// claiming is a queue whose claims fail, or hang, as those of a database that is down.
type claiming struct {
	*Memory
	fails, hangs atomic.Bool
	claims       atomic.Int32
	hanging      atomic.Int32 // claims under way that hang
}

func (q *claiming) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	q.claims.Add(1)
	if q.hangs.Load() {
		q.hanging.Add(1)
		defer q.hanging.Add(-1)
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
	for _, want := range []string{`"msg":"could not claim jobs"`, `"failures":1`, `"failures":2`} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("the log does not say %s: %s", want, buf.String())
		}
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
	eventually(t, "a claim that hangs", func() bool { return q.hanging.Load() == 1 })
	// The claim is waited for a second (stopClaim), and the job has the rest of the grace.
	time.AfterFunc(stopClaim+500*time.Millisecond, func() { close(finish) })
	report := stopsWithin(t, c, 10*time.Second, 8*time.Second)
	if report.Finished != 1 || report.Released != 0 {
		t.Errorf("report %+v, want the running job finished", report)
	}
}

// stopsWithin stops the consumer, and fails when that takes longer than limit.
func stopsWithin(t *testing.T, c *Consumer, grace, limit time.Duration) StopReport {
	t.Helper()
	stopped := make(chan StopReport, 1)
	go func() { stopped <- c.Stop(grace) }()
	select {
	case report := <-stopped:
		return report
	case <-time.After(limit):
		t.Fatalf("Stop has not returned after %v", limit)
		return StopReport{}
	}
}

// A handler that panics fails its own job, attempt after attempt; the other jobs go on, and the log
// says where the bug is without the text of the panic, which may quote a partner.
func TestAHandlerThatPanicsFailsItsJobAlone(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"bad":true}`)
	send(t, q, `{"bad":false}`)
	var good atomic.Int32
	var buf safeBuffer
	var outcome atomic.Value
	c := consumer(t, q, func(_ context.Context, job ClaimedJob, _ JobContext) error {
		if strings.Contains(string(job.Message), "true") {
			panic("ORDER 4711 of the partner")
		}
		good.Add(1)
		return nil
	}, func(o *Options) {
		o.Logger = slog.New(slog.NewJSONHandler(&buf, nil))
		o.Result = func(_ ClaimedJob, err error) []Outgoing {
			if err != nil {
				outcome.Store(err)
			}
			return nil
		}
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the other job, and the end of this one", func() bool { return good.Load() == 1 && len(q.Dead("deliver")) == 1 })
	dead := q.Dead("deliver")[0]
	if dead.Attempts != 5 || !strings.Contains(dead.Reason, "5 attempts, the last failed: panic") {
		t.Errorf("dead letter %+v, want five attempts that failed", dead)
	}
	var bug *obs.PanicError
	if err, _ := outcome.Load().(error); !errors.As(err, &bug) {
		t.Errorf("the result is given %v, want the panic", outcome.Load())
	}
	for _, want := range []string{`"errorCode":"PANIC"`, `"errorAt":"jobs.TestAHandlerThatPanicsFailsItsJobAlone`} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("the log does not say %s: %s", want, buf.String())
		}
	}
	if strings.Contains(buf.String(), "4711") {
		t.Errorf("the log quotes the panic: %s", buf.String())
	}
}

// A job whose result meets a bug ends all the same, without one: it would come back for ever.
func TestAJobEndsWhenItsResultMeetsABug(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var ran atomic.Int32
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { ran.Add(1); return nil }, func(o *Options) {
		o.Result = func(ClaimedJob, error) []Outgoing { panic("a bug") }
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the end of the job", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return ran.Load() == 1 && s.Depth == 0 && s.InFlight == 0
	})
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
