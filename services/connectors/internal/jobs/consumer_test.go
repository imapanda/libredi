package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/commit"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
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

// A job whose sender tries again itself leaves its result, and no letter. Without a result nobody
// would know of it: the letter stays.
func TestConsumerLeavesNoLetterOfAJobItsSenderSendsAgain(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"kind":"alert"}`)
	send(t, q, `{"kind":"alert, not trusted"}`)
	send(t, q, `{"kind":"file"}`)
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { return errors.New("still down") },
		func(o *Options) {
			o.MaxAttempts = 2
			o.NoLetter = func(j ClaimedJob) bool { return strings.Contains(string(j.Message), "alert") }
			o.Result = func(j ClaimedJob, _ error) []Outgoing {
				if strings.Contains(string(j.Message), "not trusted") {
					return nil
				}
				return []Outgoing{{Queue: "results", Message: j.Message}}
			}
		})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the three jobs given up on", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return s.Depth == 0 && s.InFlight == 0 && len(q.Dead("deliver")) == 2
	})
	for _, d := range q.Dead("deliver") {
		if string(d.Message) == `{"kind":"alert"}` {
			t.Errorf("a letter for a job its sender sends again: %+v", d)
		}
	}
	if s, _ := q.Stats(t.Context(), "results"); s.Depth != 2 {
		t.Errorf("%d results, want those of the alert and of the file", s.Depth)
	}
}

// Nor does one cut past NoReturn, by a crash in the middle of a mail: its result says so.
func TestConsumerLeavesNoLetterOfAnInterruptedJobItsSenderSendsAgain(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"kind":"alert"}`)
	claimed, err := q.Claim(t.Context(), "deliver", 1, 0) // a replica that crashed: its lease is over
	if err != nil || len(claimed) != 1 {
		t.Fatalf("%+v, %v", claimed, err)
	}
	if ok, err := q.Commit(t.Context(), claimed[0].Claim, 0); !ok || err != nil {
		t.Fatalf("%v, %v", ok, err)
	}
	var ran atomic.Bool
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { ran.Store(true); return nil },
		func(o *Options) {
			o.NoLetter = func(ClaimedJob) bool { return true }
			o.Result = func(j ClaimedJob, err error) []Outgoing {
				if !errors.Is(err, ErrInterrupted) {
					t.Errorf("the result of %v, want ErrInterrupted", err)
				}
				return []Outgoing{{Queue: "results", Message: j.Message}}
			}
		})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the result", func() bool {
		s, _ := q.Stats(t.Context(), "results")
		return s.Depth == 1
	})
	if ran.Load() || len(q.Dead("deliver")) != 0 {
		t.Fatalf("ran %v, dead %+v; want a result and no letter", ran.Load(), q.Dead("deliver"))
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

// downQueue is a queue whose database does not answer while down.
type downQueue struct {
	*Memory
	down atomic.Bool
}

func (q *downQueue) Claim(ctx context.Context, queue string, n int, lease time.Duration) ([]ClaimedJob, error) {
	if q.down.Load() {
		return nil, errors.New("no database")
	}
	return q.Memory.Claim(ctx, queue, n, lease)
}

// A consumer takes jobs while its queue answers, with or without a job to give, and while every worker
// has one; not once it stops.
func TestAConsumerSaysWhetherItTakesJobs(t *testing.T) {
	q := &downQueue{Memory: &Memory{}}
	release := make(chan struct{})
	c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, Concurrency: 1, Poll: time.Millisecond, Logger: quiet,
		Handler: func(context.Context, ClaimedJob, JobContext) error { <-release; return nil }})
	if err != nil {
		t.Fatal(err)
	}
	becomes := func(when string, want bool) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); c.Taking(time.Second) != want; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("%s: taking jobs is not %v", when, want)
			}
		}
	}
	becomes("before it starts", false)
	c.Start()
	becomes("with nothing to do", true)
	q.down.Store(true)
	becomes("the queue does not answer", false)
	q.down.Store(false)
	if _, err := q.Send(t.Context(), "deliver", json.RawMessage(`{"type":"transport.deliver","version":1}`), 0); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the job to run", func() bool { return c.Running() == 1 })
	time.Sleep(50 * time.Millisecond) // no claim for longer than that, as the only worker is busy
	if !c.Taking(20 * time.Millisecond) {
		t.Error("with every worker busy: not taking jobs")
	}
	close(release)
	c.Stop(time.Second)
	becomes("stopped", false)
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
	if len(jobs) != 1 || jobs[0].Attempt != 1 {
		t.Fatalf("the given-back job is not ready at once, as if it had not been claimed: %+v", jobs)
	}
}

// A delivery whose file has left is waited for a little longer than the rest: given back then, the
// file would be sent a second time although its destination has it.
func TestStopWaitsForADeliveryThatHasLeft(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"n":1}`)
	send(t, q, `{"n":2}`)
	started := make(chan struct{}, 2)
	answered := make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, j ClaimedJob, _ JobContext) error {
		if !strings.Contains(string(j.Message), `"n":1`) {
			started <- struct{}{}
			<-ctx.Done()
			return ctx.Err()
		}
		end, err := commit.Begin(ctx)
		if err != nil {
			return err
		}
		defer end()
		started <- struct{}{}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-answered: // the destination has the file
			return nil
		}
	}, func(o *Options) { o.Lease = time.Minute })
	c.Start()
	<-started
	<-started
	reported := make(chan StopReport, 1)
	go func() { reported <- c.Stop(50 * time.Millisecond) }()
	// The one that had not sent anything is given back at the end of the grace.
	eventually(t, "the other job given back", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return s.Depth == 1
	})
	close(answered)
	if report := <-reported; report.Finished != 1 || report.Released != 1 {
		t.Fatalf("report %+v", report)
	}
	jobs, _ := q.Claim(t.Context(), "deliver", 5, time.Second)
	if len(jobs) != 1 || !strings.Contains(string(jobs[0].Message), `"n":2`) {
		t.Fatalf("left in the queue: %+v", jobs)
	}
}

// A job the stop cuts short did not fail: on its last attempt too it is given back, never given up.
func TestStopNeverGivesAJobUp(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"n":1}`) // about to send its file as the consumer stops
	send(t, q, `{"n":2}`) // its destination answers with a failure as the consumer stops
	started := make(chan struct{}, 2)
	stopping, answered := make(chan struct{}), make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, j ClaimedJob, jc JobContext) error {
		if !jc.LastAttempt {
			t.Error("not the last attempt")
		}
		if strings.Contains(string(j.Message), `"n":1`) {
			started <- struct{}{}
			<-stopping
			for { // until the stop has reached it
				end, err := commit.Begin(ctx)
				if err != nil {
					return err
				}
				end()
			}
		}
		end, err := commit.Begin(ctx)
		if err != nil {
			return err
		}
		started <- struct{}{}
		<-answered
		end()
		<-ctx.Done() // the wait before its next try
		return fmt.Errorf("status 503: %w", ctx.Err())
	}, func(o *Options) { o.Lease, o.MaxAttempts = time.Minute, 1 })
	c.Start()
	<-started
	<-started
	reported := make(chan StopReport, 1)
	go func() { reported <- c.Stop(20 * time.Millisecond) }()
	close(stopping)
	close(answered)
	<-reported
	if dead := q.Dead("deliver"); len(dead) != 0 {
		t.Fatalf("given up: %+v", dead)
	}
	// The next replica runs both, on their last attempt still: nothing was counted against them.
	var ran atomic.Int32
	next := consumer(t, q, func(_ context.Context, _ ClaimedJob, jc JobContext) error {
		if jc.Attempt != 1 {
			t.Errorf("attempt %d, want 1", jc.Attempt)
		}
		ran.Add(1)
		return nil
	}, func(o *Options) { o.Lease, o.MaxAttempts = time.Minute, 1 })
	next.Start()
	defer next.Stop(time.Second)
	eventually(t, "both jobs done by the next replica", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return ran.Load() == 2 && s.Depth == 0 && s.InFlight == 0
	})
	if dead := q.Dead("deliver"); len(dead) != 0 {
		t.Fatalf("given up by the next replica: %+v", dead)
	}
}

// A delivery that left and was not answered in time is given back too, its attempt counted: it was
// made, and its destination may have the file.
func TestStopCountsADeliveryThatWasNotAnswered(t *testing.T) {
	q := &Memory{}
	send(t, q, `{}`)
	sent := make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		end, err := commit.Begin(ctx)
		if err != nil {
			return err
		}
		defer end()
		close(sent)
		<-ctx.Done()
		return ctx.Err()
	}, func(o *Options) { o.Lease, o.Heartbeat = time.Minute, 5*time.Millisecond })
	c.Start()
	<-sent
	if report := c.Stop(time.Millisecond); report != (StopReport{Released: 1}) {
		t.Fatalf("report %+v", report)
	}
	if jobs, _ := q.Claim(t.Context(), "deliver", 5, time.Second); len(jobs) != 1 || jobs[0].Attempt != 2 {
		t.Fatalf("left for the next replica: %+v, want its second attempt", jobs)
	}
}

// Nothing of a stopped run may touch the job once it is given back: the next claim has the same
// attempt, so a late renewal would hold it, and a late statement end it.
func TestNothingRenewsAJobThatTheStopGaveBack(t *testing.T) {
	q := &slowExtend{Memory: &Memory{}, asked: make(chan struct{}), answer: make(chan struct{})}
	send(t, q.Memory, `{}`)
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		<-ctx.Done()
		return ctx.Err()
	}, func(o *Options) { o.Lease, o.Heartbeat = time.Minute, time.Millisecond })
	c.Start()
	<-q.asked // a renewal is on its way
	stopped := make(chan StopReport)
	go func() { stopped <- c.Stop(time.Millisecond) }()
	select {
	case report := <-stopped:
		if report.Released != 1 {
			t.Fatalf("report %+v", report)
		}
	case <-time.After(20 * time.Millisecond):
		close(q.answer)
		<-stopped
	}
	if jobs, _ := q.Claim(t.Context(), "deliver", 5, time.Second); len(jobs) != 1 {
		t.Fatalf("given back %+v, want the job", jobs)
	}
	if n := q.late.Load(); n != 0 {
		t.Fatalf("%d renewals after the job was given back", n)
	}
}

// slowExtend answers its first renewal when told, and counts those that come after a Defer.
type slowExtend struct {
	*Memory
	once          sync.Once
	asked, answer chan struct{}
	deferred      atomic.Bool
	late          atomic.Int32
}

func (q *slowExtend) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	if q.deferred.Load() {
		q.late.Add(1)
	}
	q.once.Do(func() { close(q.asked); <-q.answer })
	if q.deferred.Load() {
		q.late.Add(1)
	}
	return q.Memory.Extend(ctx, c, lease)
}

func (q *slowExtend) Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	q.deferred.Store(true)
	return q.Memory.Defer(ctx, c, delay)
}

func TestQueueNamesAndRoomForTheDeadLetterQueue(t *testing.T) {
	longest := "q" + strings.Repeat("x", 40) // 41, as @libredi/queue allows: 45 with "_dlq"
	if err := checkWithDeadLetter(longest); err != nil {
		t.Fatal(err)
	}
	if err := CheckQueue(longest + DeadLetterSuffix); err != nil {
		t.Fatalf("its dead-letter queue cannot be read: %v", err)
	}
	if CheckQueue(longest+"x") == nil || checkWithDeadLetter(longest+"x") == nil {
		t.Fatal("a queue name longer than @libredi/queue allows accepted")
	}
	if checkWithDeadLetter("deliver"+DeadLetterSuffix) == nil {
		t.Fatal("a dead-letter queue accepted as a queue whose jobs may be dead-lettered")
	}
	for _, bad := range []string{"", "Upper", "1st", "a-b", `a";drop`, strings.Repeat("x", 48), "_dlq"} {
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

func TestConsumerFollowsTheJobAndCountsIt(t *testing.T) {
	q := &Memory{}
	if _, err := q.Send(t.Context(), "deliver", json.RawMessage(`{"type":"transport.deliver","messageId":"0b0a5f5e-5d0c-4f43-9d52-4a3f0d9d7a11",`+
		`"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa1c3d02e7-01"}`), 0); err != nil {
		t.Fatal(err)
	}
	var buf safeBuffer
	reg := obs.NewRegistry()
	var calls atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		tr, ok := obs.TraceFrom(ctx)
		if !ok || tr.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" {
			t.Errorf("trace %+v", tr)
		}
		if calls.Add(1) == 1 {
			return errors.New("partner answered: price 12.50 refused")
		}
		return nil
	}, func(o *Options) { o.Logger = obs.NewLogger("connectors", &buf, slog.LevelInfo); o.Metrics = reg })
	c.Start()
	eventually(t, "two runs", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return calls.Load() == 2 && s.Depth == 0 && s.InFlight == 0
	})
	c.Stop(time.Second)
	logs := buf.String()
	if strings.Contains(logs, "12.50") {
		t.Fatalf("an error's text reached the logs: %s", logs)
	}
	if !strings.Contains(logs, `"traceId":"4bf92f3577b34da6a3ce929d0e0e4736"`) || !strings.Contains(logs, `"messageId":"0b0a5f5e-5d0c-4f43-9d52-4a3f0d9d7a11"`) {
		t.Fatalf("job logs without the job's ids: %s", logs)
	}
	m := reg.Render()
	for _, want := range []string{
		`libredi_jobs_total{queue="deliver",type="transport.deliver",outcome="retried"} 1`,
		`libredi_jobs_total{queue="deliver",type="transport.deliver",outcome="succeeded"} 1`,
		`libredi_job_duration_seconds_count{queue="deliver",type="transport.deliver"} 2`,
		`libredi_job_wait_seconds_count{queue="deliver",type="transport.deliver"} 2`,
	} {
		if !strings.Contains(m, want) {
			t.Errorf("metrics miss %q", want)
		}
	}
}

// safeBuffer is a bytes.Buffer safe for the goroutines of the consumer.
type safeBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *safeBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// A handler busy for a job (its endpoint at its limit) defers it: the job comes back later with
// the same attempt, and is neither retried as a failure nor dead-lettered for waiting.
// slowRenewals records the renewals and the deferrals of the claims, a renewal taking a while
// as over a slow database.
type slowRenewals struct {
	*Memory
	mu     sync.Mutex
	events []string
}

func (q *slowRenewals) record(e string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.events = append(q.events, e)
}

func (q *slowRenewals) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	q.record("renewal")
	time.Sleep(30 * time.Millisecond)
	defer q.record("renewed")
	return q.Memory.Extend(ctx, c, lease)
}

func (q *slowRenewals) Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	q.record("deferred")
	return q.Memory.Defer(ctx, c, delay)
}

// A renewal under way when the handler answers busy ends before the job is deferred: the next
// claim has the same attempt, so a renewal after the deferral would renew it.
func TestConsumerDefersAJobOnlyOnceItsHeartbeatStopped(t *testing.T) {
	q := &slowRenewals{Memory: &Memory{}}
	send(t, q, `{"type":"transport.push"}`)
	var calls atomic.Int32
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error {
		if calls.Add(1) == 1 {
			// Busy while a renewal is under way.
			for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
				q.mu.Lock()
				renewing := slices.Contains(q.events, "renewal")
				q.mu.Unlock()
				if renewing {
					break
				}
			}
			return retry.After(fmt.Errorf("%w: endpoint partner-sftp", ErrBusy), 10*time.Millisecond)
		}
		return nil
	}, func(o *Options) { o.Heartbeat = 20 * time.Millisecond })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "completion", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return calls.Load() == 2 && s.Depth == 0 && s.InFlight == 0
	})
	var events []string
	eventually(t, "every renewal ended", func() bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		events = slices.Clone(q.events)
		count := func(e string) (n int) {
			for _, x := range events {
				if x == e {
					n++
				}
			}
			return n
		}
		return count("renewal") == count("renewed")
	})
	at := slices.Index(events, "deferred")
	if at < 0 || !slices.Contains(events[:at], "renewal") {
		t.Fatalf("events %v: want renewals, then the deferral", events)
	}
	for _, e := range events[at+1:] {
		if e == "renewed" {
			t.Fatalf("events %v: a renewal of the deferred claim ended after the deferral", events)
		}
	}
}

func TestConsumerDefersABusyJobWithoutCountingItsAttempts(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"type":"transport.push"}`)
	var calls, attempt atomic.Int32
	c := consumer(t, q, func(_ context.Context, _ ClaimedJob, jc JobContext) error {
		if calls.Add(1) <= 5 {
			return retry.After(fmt.Errorf("%w: endpoint partner-sftp", ErrBusy), 10*time.Millisecond)
		}
		attempt.Store(int32(jc.Attempt))
		return nil
	}, func(o *Options) { o.MaxAttempts = 3 })
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "completion", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return calls.Load() == 6 && s.Depth == 0 && s.InFlight == 0
	})
	if len(q.Dead("deliver")) != 0 || attempt.Load() != 1 {
		t.Fatalf("dead letters %v, attempt %d: a busy job ran out of attempts", q.Dead("deliver"), attempt.Load())
	}
}

// #664: a job that fails for what may pass is tried again for RetryFor, whatever the number of
// its attempts, less and less often; after that, its attempts count, and it is given up on.
func TestRetryForOutlastsAnOutage(t *testing.T) {
	for age, want := range map[time.Duration][2]time.Duration{
		0:                {2 * time.Second, 4 * time.Second},
		20 * time.Second: {4 * time.Second, 8 * time.Second},
		10 * time.Minute: {2 * time.Minute, 4 * time.Minute},
		12 * time.Hour:   {5 * time.Minute, 10 * time.Minute},
	} {
		for range 50 {
			if d := RetryDelay(age); d < want[0] || d > want[1] {
				t.Fatalf("a job sent %v ago waits %v, want %v to %v", age, d, want[0], want[1])
			}
		}
	}

	// What the job needs may ask for longer, an hour at most.
	for asked, want := range map[time.Duration][2]time.Duration{
		0:                {2 * time.Second, 4 * time.Second},
		20 * time.Minute: {20 * time.Minute, 20 * time.Minute},
		24 * time.Hour:   {time.Hour, time.Hour},
	} {
		if d := RetryDelayFor(fmt.Errorf("webhook: %w", retry.After(errors.New("429"), asked)), 0); d < want[0] || d > want[1] {
			t.Errorf("asked to wait %v: %v, want %v to %v", asked, d, want[0], want[1])
		}
	}

	down := errors.New("connection refused")
	for name, c := range map[string]struct {
		age     time.Duration
		err     error
		counted bool // the attempt counts: the job is dead-lettered after MaxAttempts
	}{
		"just sent":                   {0, down, false},
		"after a night":               {14 * time.Hour, down, false},
		"after RetryFor":              {25 * time.Hour, down, true},
		"refused for good, just sent": {0, retry.Permanent(errors.New("conflict")), true},
		"past the timeout of a run":   {0, errTimeout, true},
	} {
		q := &recordingQueue{}
		c2, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, MaxAttempts: 1, RetryFor: 24 * time.Hour, Logger: quiet,
			Handler: func(context.Context, ClaimedJob, JobContext) error { return nil }})
		if err != nil {
			t.Fatal(err)
		}
		job := ClaimedJob{Claim: Claim{Queue: "deliver", ID: "1", Attempt: 1}, EnqueuedAt: time.Now().Add(-c.age)}
		c2.fail(t.Context(), job, "transport.deliver", quiet, c.err)
		if c.counted && (q.deferred != 0 || q.dead != 1) || !c.counted && (q.deferred != 1 || q.dead != 0) {
			t.Errorf("%s: deferred %d, dead-lettered %d", name, q.deferred, q.dead)
		}
	}
	// A queue that does not say when the job was sent: its attempts count, as without RetryFor.
	q := &recordingQueue{}
	c, _ := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, MaxAttempts: 1, RetryFor: time.Hour, Logger: quiet,
		Handler: func(context.Context, ClaimedJob, JobContext) error { return nil }})
	c.fail(t.Context(), ClaimedJob{Claim: Claim{Queue: "deliver", ID: "1", Attempt: 1}}, "transport.deliver", quiet, down)
	if q.dead != 1 {
		t.Errorf("a job without its time of sending: deferred %d, dead-lettered %d", q.deferred, q.dead)
	}
}

// recordingQueue counts how jobs end.
type recordingQueue struct {
	Queue
	deferred, dead int
}

func (q *recordingQueue) Defer(context.Context, Claim, time.Duration) (bool, error) {
	q.deferred++
	return true, nil
}

func (q *recordingQueue) DeadLetter(context.Context, Claim, string, ...Outgoing) (bool, error) {
	q.dead++
	return true, nil
}

// A panic while one job is handled is that job's failure: it is given up on after its attempts, the
// others go on, and so does the service.
func TestAPanicIsTheFailureOfItsJob(t *testing.T) {
	q := &Memory{}
	send(t, q, `{"type":"transport.deliver","odd":true}`)
	send(t, q, `{"type":"transport.deliver"}`)
	var failed error
	c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, MaxAttempts: 2, RetryFor: time.Hour, Logger: quiet,
		Poll: time.Millisecond, Backoff: func(int) time.Duration { return 0 },
		Result: func(_ ClaimedJob, err error) []Outgoing {
			if err != nil {
				failed = err
			}
			return nil
		},
		Handler: func(_ context.Context, job ClaimedJob, _ JobContext) error {
			if strings.Contains(string(job.Message), "odd") {
				answer, start, end := []byte("227 )("), 6, 4
				_ = answer[start:end] // as a library that parses an odd answer does
			}
			return nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	c.Start()
	deadline := time.Now().Add(10 * time.Second)
	for s, _ := q.Stats(t.Context(), "deliver"); (s.DeadLettered != 1 || s.Depth+s.InFlight != 0) && time.Now().Before(deadline); s, _ = q.Stats(t.Context(), "deliver") {
		time.Sleep(5 * time.Millisecond)
	}
	c.Stop(time.Second)
	dead := q.Dead("deliver")
	if len(dead) != 1 || !strings.Contains(string(dead[0].Message), "odd") {
		t.Fatalf("dead letters %+v, want the odd job alone", dead)
	}
	var panicked *obs.PanicError
	if !errors.As(failed, &panicked) || panicked.Code() != "PANIC" {
		t.Fatalf("the result says %v", failed)
	}
	if n := len([]rune(dead[0].Reason)); n > maxReason {
		t.Errorf("a reason of %d characters", n)
	}
}
