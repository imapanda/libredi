package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// clock is a settable clock for the memory queue.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *clock) Add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// harness is one Queue under test: pass runs a lease of one second out.
type harness struct {
	q     Queue
	pass  func()
	queue string
	dead  func(t *testing.T) []DeadLetter
	// archived counts the jobs in pgmq's archive table; nil for the memory queue.
	archived func(t *testing.T) int
}

func memoryHarness(t *testing.T) harness {
	c := &clock{now: time.Unix(1_700_000_000, 0)}
	m := &Memory{Now: c.Now}
	name := "contract"
	return harness{q: m, pass: func() { c.Add(1100 * time.Millisecond) }, queue: name,
		dead: func(*testing.T) []DeadLetter { return m.Dead(name) }}
}

func postgresHarness(t *testing.T) harness {
	url := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL is not set")
	}
	pool, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	p := &Postgres{Pool: pool}
	name := "t_" + strings.ToLower(strings.NewReplacer("/", "_", "-", "_").Replace(t.Name()))
	if len(name) > 40 {
		name = name[:40]
	}
	for _, q := range []string{name, name + DeadLetterSuffix} {
		_, _ = pool.Exec(t.Context(), "select pgmq.drop_queue($1)", q)
	}
	if err := p.Create(t.Context(), name); err != nil {
		t.Fatal(err)
	}
	return harness{q: p, pass: func() { time.Sleep(1100 * time.Millisecond) }, queue: name,
		archived: func(t *testing.T) int {
			_, a, _ := tables(name)
			var n int
			if err := pool.QueryRow(t.Context(), "select count(*) from "+a).Scan(&n); err != nil {
				t.Fatal(err)
			}
			return n
		},
		dead: func(t *testing.T) []DeadLetter {
			jobs, err := p.Claim(t.Context(), name+DeadLetterSuffix, 10, time.Minute)
			if err != nil {
				t.Fatal(err)
			}
			var out []DeadLetter
			for _, j := range jobs {
				var d DeadLetter
				if err := json.Unmarshal(j.Message, &d); err != nil {
					t.Fatal(err)
				}
				out = append(out, d)
			}
			return out
		}}
}

func TestQueueContract(t *testing.T) {
	for name, h := range map[string]func(*testing.T) harness{"memory": memoryHarness, "postgres": postgresHarness} {
		t.Run(name, func(t *testing.T) {
			t.Run("claim and complete", func(t *testing.T) { contractComplete(t, h(t)) })
			t.Run("fencing after the lease runs out", func(t *testing.T) { contractFencing(t, h(t)) })
			t.Run("commit", func(t *testing.T) { contractCommit(t, h(t)) })
			t.Run("a lease run out that nobody took", func(t *testing.T) { contractLateHolder(t, h(t)) })
			t.Run("release and dead-letter", func(t *testing.T) { contractRelease(t, h(t)) })
			t.Run("age of the jobs that are ready", func(t *testing.T) { contractAge(t, h(t)) })
			t.Run("defer without counting the attempt", func(t *testing.T) { contractDefer(t, h(t)) })
			t.Run("messages sent with the end of a job", func(t *testing.T) { contractOutgoing(t, h(t)) })
		})
	}
}

func claimOne(t *testing.T, h harness) ClaimedJob {
	t.Helper()
	jobs, err := h.q.Claim(context.Background(), h.queue, 5, time.Second)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("claim: %v, %v", jobs, err)
	}
	return jobs[0]
}

func contractComplete(t *testing.T, h harness) {
	ctx := t.Context()
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{"type":"transport.push","n":1}`), 0); err != nil {
		t.Fatal(err)
	}
	j := claimOne(t, h)
	var m map[string]any
	if err := json.Unmarshal(j.Message, &m); err != nil || m["n"] != float64(1) || j.Attempt != 1 || !j.LeaseEndsAt.After(j.EnqueuedAt) {
		t.Fatalf("claimed %+v (%s)", j, j.Message)
	}
	if more, _ := h.q.Claim(ctx, h.queue, 5, time.Second); len(more) != 0 {
		t.Fatalf("a held job was claimed twice: %v", more)
	}
	if s, err := h.q.Stats(ctx, h.queue); err != nil || s.Depth != 0 || s.InFlight != 1 {
		t.Fatalf("stats while held: %+v, %v", s, err)
	}
	if ok, err := h.q.Complete(ctx, j.Claim); err != nil || !ok {
		t.Fatalf("complete: %v, %v", ok, err)
	}
	if ok, _ := h.q.Complete(ctx, j.Claim); ok {
		t.Fatal("completed twice")
	}
	if h.archived != nil && h.archived(t) != 0 {
		t.Fatal("a completed job was archived: it is deleted, as in @libredi/queue")
	}
}

// read_ct alone fences: a holder whose lease ran out still holds the job while nobody
// claimed it again, and may extend, release or finish it, as in @libredi/queue.
func contractLateHolder(t *testing.T, h harness) {
	ctx := t.Context()
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	j := claimOne(t, h)
	h.pass()
	if ok, err := h.q.Extend(ctx, j.Claim, time.Minute); !ok || err != nil {
		t.Fatalf("extend after the lease ran out: %v, %v", ok, err)
	}
	if ok, err := h.q.Complete(ctx, j.Claim); !ok || err != nil {
		t.Fatalf("complete after the lease ran out: %v, %v", ok, err)
	}
	if more, _ := h.q.Claim(ctx, h.queue, 5, time.Second); len(more) != 0 {
		t.Fatalf("the completed job came back: %v", more)
	}
}

func contractFencing(t *testing.T, h harness) {
	ctx := t.Context()
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	first := claimOne(t, h)
	h.pass() // the lease runs out: the job is ready again
	second := claimOne(t, h)
	if second.Attempt != 2 || second.ID != first.ID {
		t.Fatalf("second claim %+v", second.Claim)
	}
	for name, op := range map[string]func() (bool, error){
		"extend":      func() (bool, error) { return h.q.Extend(ctx, first.Claim, time.Second) },
		"complete":    func() (bool, error) { return h.q.Complete(ctx, first.Claim) },
		"release":     func() (bool, error) { return h.q.Release(ctx, first.Claim, 0) },
		"dead-letter": func() (bool, error) { return h.q.DeadLetter(ctx, first.Claim, "x") },
	} {
		if ok, err := op(); ok || err != nil {
			t.Errorf("%s by the fenced holder: %v, %v", name, ok, err)
		}
	}
	if ok, err := h.q.Extend(ctx, second.Claim, time.Second); !ok || err != nil {
		t.Fatalf("extend by the current holder: %v, %v", ok, err)
	}
	if ok, _ := h.q.Complete(ctx, second.Claim); !ok {
		t.Fatal("the current holder could not complete")
	}
}

// Commit renews the lease and leaves a mark that the next claim sees, until the job is given back.
func contractCommit(t *testing.T, h harness) {
	ctx := t.Context()
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	first := claimOne(t, h)
	if ok, err := h.q.Commit(ctx, first.Claim, time.Second); !ok || err != nil || first.Committed {
		t.Fatalf("commit: %v, %v; first claim %+v", ok, err, first)
	}
	if more, _ := h.q.Claim(ctx, h.queue, 5, time.Second); len(more) != 0 {
		t.Fatalf("claimed under its lease: %v", more)
	}
	h.pass()
	second := claimOne(t, h)
	if !second.Committed || string(second.Message) != `{}` {
		t.Fatalf("second claim %+v, want the mark", second)
	}
	if ok, err := h.q.Commit(ctx, first.Claim, time.Second); ok || err != nil {
		t.Fatalf("commit by the fenced holder: %v, %v", ok, err)
	}
	if ok, err := h.q.Release(ctx, second.Claim, 0); !ok || err != nil {
		t.Fatalf("release: %v, %v", ok, err)
	}
	third := claimOne(t, h)
	if third.Committed {
		t.Fatal("the mark is still there once the job was given back")
	}
	if ok, err := h.q.Release(ctx, third.Claim, 0); !ok || err != nil { // without a mark to take
		t.Fatalf("release: %v, %v", ok, err)
	}
	fourth := claimOne(t, h)
	if ok, err := h.q.Commit(ctx, fourth.Claim, time.Second); !ok || err != nil {
		t.Fatalf("commit: %v, %v", ok, err)
	}
	if ok, err := h.q.Defer(ctx, fourth.Claim, 0); !ok || err != nil {
		t.Fatalf("defer: %v, %v", ok, err)
	}
	if fifth := claimOne(t, h); fifth.Committed || fifth.Attempt != fourth.Attempt {
		t.Fatalf("the claim after a deferral: %+v, want no mark, and the same attempt", fifth)
	}
}

func contractRelease(t *testing.T, h harness) {
	ctx := t.Context()
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{"n":2}`), 0); err != nil {
		t.Fatal(err)
	}
	j := claimOne(t, h)
	if ok, _ := h.q.Release(ctx, j.Claim, 0); !ok {
		t.Fatal("release")
	}
	again := claimOne(t, h)
	if again.Attempt != 2 {
		t.Fatalf("attempt after release: %d", again.Attempt)
	}
	if ok, err := h.q.DeadLetter(ctx, again.Claim, "invalid message"); !ok || err != nil {
		t.Fatalf("dead-letter: %v, %v", ok, err)
	}
	if s, _ := h.q.Stats(ctx, h.queue); s.Depth != 0 || s.InFlight != 0 || s.DeadLettered != 1 {
		t.Fatalf("stats after dead-letter: %+v", s)
	}
	dead := h.dead(t)
	if len(dead) != 1 || dead[0].Reason != "invalid message" || dead[0].Attempts != 2 || !strings.Contains(string(dead[0].Message), `"n"`) {
		t.Fatalf("dead letters %+v", dead)
	}
	if h.archived != nil && h.archived(t) != 0 {
		t.Fatal("a dead-lettered job was archived: its letter holds it, as in @libredi/queue")
	}
}

func contractOutgoing(t *testing.T, h harness) {
	ctx := t.Context()
	out := h.queue + DeadLetterSuffix // a queue every harness has
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	first := claimOne(t, h)
	h.pass()
	second := claimOne(t, h)
	result := Outgoing{Queue: out, Message: json.RawMessage(`{"outcome":"delivered"}`)}
	if ok, err := h.q.Complete(ctx, first.Claim, result); ok || err != nil {
		t.Fatalf("fenced complete: %v, %v", ok, err)
	}
	if got, _ := h.q.Claim(ctx, out, 10, time.Minute); len(got) != 0 {
		t.Fatalf("a fenced complete sent %d messages", len(got))
	}
	if ok, err := h.q.Complete(ctx, second.Claim, result); !ok || err != nil {
		t.Fatalf("complete: %v, %v", ok, err)
	}
	got, err := h.q.Claim(ctx, out, 10, time.Minute)
	if err != nil || len(got) != 1 || !strings.Contains(string(got[0].Message), "delivered") {
		t.Fatalf("sent with the end of the job: %v, %v", got, err)
	}
}

func TestPostgresCheckQueuesFindsMissingQueues(t *testing.T) {
	h := postgresHarness(t)
	p := h.q.(*Postgres)
	if err := p.CheckQueues(t.Context(), h.queue, h.queue+DeadLetterSuffix); err != nil {
		t.Fatalf("created queues reported missing: %v", err)
	}
	err := p.CheckQueues(t.Context(), h.queue, "no_such_queue_here")
	if !errors.Is(err, ErrMissingQueue) || !strings.Contains(err.Error(), "no_such_queue_here") || strings.Contains(err.Error(), "["+h.queue) {
		t.Fatalf("got %v", err)
	}
}

// A deferred job comes back with the attempt it had: a job waiting for a busy endpoint does not
// run out of attempts.
func contractDefer(t *testing.T, h harness) {
	ctx := t.Context()
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{"n":3}`), 0); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		j := claimOne(t, h)
		if j.Attempt != 1 {
			t.Fatalf("attempt after deferrals: %d", j.Attempt)
		}
		if ok, err := h.q.Defer(ctx, j.Claim, 0); !ok || err != nil {
			t.Fatalf("defer: %v, %v", ok, err)
		}
		if ok, _ := h.q.Defer(ctx, j.Claim, 0); ok {
			t.Fatal("a claim deferred twice")
		}
	}
	j := claimOne(t, h)
	if ok, err := h.q.Complete(ctx, j.Claim); !ok || err != nil || j.Attempt != 1 {
		t.Fatalf("complete after deferrals: %v, %v, attempt %d", ok, err, j.Attempt)
	}
}

// The age of a queue is how long a job that is ready has waited to be claimed, not how long ago it
// was sent: a job between two tries, or claimed, makes no queue late (LibrediQueueStuck).
func contractAge(t *testing.T, h harness) {
	ctx := t.Context()
	age := func(when string, want int64) {
		t.Helper()
		if s, err := h.q.Stats(ctx, h.queue); err != nil || s.OldestAgeSeconds != want {
			t.Fatalf("%s: %+v, %v; want an age of %d s", when, s, err, want)
		}
	}
	age("an empty queue", 0)
	if _, err := h.q.Send(ctx, h.queue, json.RawMessage(`{"type":"transport.push"}`), 0); err != nil {
		t.Fatal(err)
	}
	h.pass()
	h.pass()
	age("nobody took it", 2)
	j := claimOne(t, h)
	age("claimed", 0)
	if ok, err := h.q.Release(ctx, j.Claim, time.Second); err != nil || !ok {
		t.Fatalf("release: %v, %v", ok, err)
	}
	age("to be tried again in a second", 0)
	h.pass()
	age("ready again a moment ago, and sent more than three seconds ago", 0)
	h.pass()
	age("nobody took it again", 1)
	// Put off without counting the attempt, as a delivery that waits for a server that is down for hours.
	j = claimOne(t, h)
	if ok, err := h.q.Defer(ctx, j.Claim, time.Second); err != nil || !ok {
		t.Fatalf("defer: %v, %v", ok, err)
	}
	age("put off for a second", 0)
	h.pass()
	h.pass()
	age("ready again for a second, and sent long before", 1)
}
