package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func consumer(t *testing.T, q Queue, h Handler, mod func(*Options)) *Consumer {
	t.Helper()
	o := Options{Queue: q, Queues: []string{"deliver"}, Handler: h, Lease: 300 * time.Millisecond,
		Poll: 5 * time.Millisecond, Backoff: func(int) time.Duration { return 0 }, Logger: quiet}
	if mod != nil {
		mod(&o)
	}
	c, err := NewConsumer(o)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func send(t *testing.T, q Queue, body string) {
	t.Helper()
	if _, err := q.Send(t.Context(), "deliver", json.RawMessage(body), 0); err != nil {
		t.Fatal(err)
	}
}

func TestConsumerRetriesThenCompletes(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"type":"transport.push"}`)
	var attempts atomic.Int32
	c := consumer(t, q, func(_ context.Context, _ ClaimedJob, jc JobContext) error {
		attempts.Add(1)
		if jc.Attempt < 3 {
			return errors.New("partner server down")
		}
		return nil
	}, nil)
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "completion", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return attempts.Load() == 3 && s.Depth == 0 && s.InFlight == 0
	})
	if len(q.Dead("deliver")) != 0 {
		t.Fatal("dead-lettered a job that succeeded")
	}
}

func TestConsumerDeadLettersPermanentAndExhaustedJobs(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"kind":"permanent"}`)
	send(t, q, `{"kind":"flaky"}`)
	c := consumer(t, q, func(_ context.Context, j ClaimedJob, _ JobContext) error {
		if strings.Contains(string(j.Message), "permanent") {
			return retry.Permanent(errors.New("invalid message"))
		}
		return errors.New("still down")
	}, func(o *Options) { o.MaxAttempts = 3 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "two dead letters", func() bool { return len(q.Dead("deliver")) == 2 })
	for _, d := range q.Dead("deliver") {
		switch {
		case strings.Contains(string(d.Message), "permanent"):
			if d.Attempts != 1 || d.Reason != "invalid message" {
				t.Errorf("permanent: %+v", d)
			}
		default:
			if d.Attempts != 3 || !strings.HasPrefix(d.Reason, "3 attempts, the last failed") {
				t.Errorf("exhausted: %+v", d)
			}
		}
	}
}

// A job that keeps killing its worker comes back with a higher attempt each time; past
// MaxAttempts it is dead-lettered without running.
func TestConsumerGivesUpOnAJobThatKeepsStoppingItsWorker(t *testing.T) {
	clk := &clock{now: time.Unix(1_700_000_000, 0)}
	q := &Memory{Now: clk.Now}
	send(t, q, `{}`)
	for range 3 { // three workers died holding it
		if jobs, _ := q.Claim(t.Context(), "deliver", 1, time.Second); len(jobs) != 1 {
			t.Fatal("claim")
		}
		clk.Add(2 * time.Second)
	}
	ran := false
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { ran = true; return nil },
		func(o *Options) { o.MaxAttempts = 3; o.Heartbeat = -1 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "dead letter", func() bool { return len(q.Dead("deliver")) == 1 })
	if ran || !strings.Contains(q.Dead("deliver")[0].Reason, "never finished") {
		t.Fatalf("ran %v, dead %+v", ran, q.Dead("deliver"))
	}
}

// lossy is a queue whose renewals answer that the job is no longer held.
type lossy struct{ *Memory }

func (l lossy) Extend(context.Context, Claim, time.Duration) (bool, error) { return false, nil }

func TestConsumerStopsAHandlerWhoseLeaseIsLost(t *testing.T) {
	q := lossy{&Memory{}}
	send(t, q, `{}`)
	cause := make(chan error, 1)
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		<-ctx.Done()
		cause <- context.Cause(ctx)
		return ctx.Err()
	}, func(o *Options) { o.Heartbeat = 20 * time.Millisecond })
	c.Start()
	defer c.Stop(time.Second)
	select {
	case err := <-cause:
		if !errors.Is(err, errLost) {
			t.Fatalf("cancelled with %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the handler kept running after its lease was lost")
	}
}

func TestConsumerTimesOutAHangingHandler(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	var calls atomic.Int32
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error {
		if calls.Add(1) == 1 {
			select {} // ignores its context entirely
		}
		return nil
	}, func(o *Options) { o.Timeout = 50 * time.Millisecond })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "a second run after the timeout", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return calls.Load() == 2 && s.Depth == 0 && s.InFlight == 0
	})
}

func TestStopGivesRunningJobsBack(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"n":1}`)
	send(t, q, `{"n":2}`)
	started := make(chan struct{}, 2)
	c := consumer(t, q, func(ctx context.Context, j ClaimedJob, _ JobContext) error {
		started <- struct{}{}
		if strings.Contains(string(j.Message), `"n":1`) {
			time.Sleep(20 * time.Millisecond) // finishes within the grace period
			return nil
		}
		<-ctx.Done() // runs until taken back
		return ctx.Err()
	}, func(o *Options) { o.Lease = time.Minute })
	c.Start()
	<-started
	<-started
	report := c.Stop(200 * time.Millisecond)
	if report.Finished != 1 || report.Released != 1 {
		t.Fatalf("report %+v", report)
	}
	jobs, _ := q.Claim(t.Context(), "deliver", 5, time.Second)
	if len(jobs) != 1 || jobs[0].Attempt != 2 {
		t.Fatalf("the given-back job is not ready at once: %+v", jobs)
	}
}

func TestQueueNamesAndRoomForTheDeadLetterQueue(t *testing.T) {
	longest := "q" + strings.Repeat("x", 42) // 43 + len("_dlq") = 47, pgmq's limit
	if err := checkWithDeadLetter(longest); err != nil {
		t.Fatal(err)
	}
	if err := CheckQueue(longest + DeadLetterSuffix); err != nil {
		t.Fatalf("its dead-letter queue cannot be read: %v", err)
	}
	if err := checkWithDeadLetter(longest + "x"); err == nil {
		t.Fatal("a queue with no room for its dead-letter queue accepted")
	}
	for _, bad := range []string{"", "Upper", "1st", "a-b", `a";drop`, strings.Repeat("x", 48)} {
		if CheckQueue(bad) == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestNewConsumerValidates(t *testing.T) {
	h := func(context.Context, ClaimedJob, JobContext) error { return nil }
	for _, o := range []Options{
		{Queues: []string{"q"}, Handler: h},
		{Queue: &Memory{}, Queues: []string{"Bad-Name"}, Handler: h},
		{Queue: &Memory{}, Queues: []string{"q"}, Handler: h, Lease: time.Second, Heartbeat: time.Second},
	} {
		if _, err := NewConsumer(o); err == nil {
			t.Errorf("%+v accepted", o)
		}
	}
}
