package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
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
	createQueueState(t, pool)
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

// createQueueState runs the migration of api.queue_state, which Stats calls, on a database that
// has pgmq only. Found by its name, whatever its number.
func createQueueState(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	files, err := filepath.Glob("../../../../packages/db/migrations/*_queue_state.sql")
	if err != nil || len(files) != 1 {
		t.Fatalf("the queue_state migration: %v, %v", files, err)
	}
	sql, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	stub := `select pg_advisory_xact_lock(7230002);`
	for _, role := range []string{"libredi_owner", "libredi_api", "libredi_worker", "libredi_connectors"} {
		stub += `do $$ begin create role ` + role + ` nologin; exception when duplicate_object then null; end $$;`
	}
	stub += `create schema if not exists api; create schema if not exists connectors;
		grant usage, create on schema api, connectors to libredi_owner;
		drop function if exists connectors.queue_state; drop function if exists api.queue_state;`
	err = pgx.BeginFunc(t.Context(), pool, func(tx pgx.Tx) error {
		for _, script := range []string{stub, string(sql), `reset role; alter function api.queue_state owner to current_user;
			alter function connectors.queue_state owner to current_user`} {
			if _, err := tx.Exec(t.Context(), script); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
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
			t.Run("groups in turn", func(t *testing.T) { contractGroups(t, h(t)) })
			t.Run("groups left out", func(t *testing.T) { contractLeaveOut(t, h(t)) })
			t.Run("a deferred job keeps its turn", func(t *testing.T) { contractDeferredTurn(t, h(t)) })
			t.Run("claimed before and new by turns", func(t *testing.T) { contractTurns(t, h(t)) })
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
	// The text of an error can quote anything a server answered.
	if ok, err := h.q.DeadLetter(ctx, again.Claim, "invalid message \x00 \xff"); !ok || err != nil {
		t.Fatalf("dead-letter: %v, %v", ok, err)
	}
	if s, _ := h.q.Stats(ctx, h.queue); s.Depth != 0 || s.InFlight != 0 || s.DeadLettered != 1 {
		t.Fatalf("stats after dead-letter: %+v", s)
	}
	dead := h.dead(t)
	if len(dead) != 1 || dead[0].Reason != "invalid message \uFFFD \uFFFD" || dead[0].Attempts != 2 || !strings.Contains(string(dead[0].Message), `"n"`) {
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

// sendGroups puts jobs of these groups in the harness's queue, in this order.
func sendGroups(t *testing.T, h harness, groups ...string) {
	t.Helper()
	if _, err := h.q.Send(t.Context(), h.queue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	var out []Outgoing
	for _, g := range groups {
		out = append(out, Outgoing{Queue: h.queue, Message: json.RawMessage(`{"group":"` + g + `"}`), Group: g})
	}
	if ok, err := h.q.Complete(t.Context(), claimOne(t, h).Claim, out...); !ok || err != nil {
		t.Fatalf("send: %v, %v", ok, err)
	}
}

// The groups of a queue are served in turn: 3 deliveries to one endpoint do not wait for the
// hundreds of another.
func contractGroups(t *testing.T, h harness) {
	groups := append(slices.Repeat([]string{"big"}, 40), "small", "small", "small")
	sendGroups(t, h, groups...)
	var got []string
	for range 2 {
		jobs, err := h.q.Claim(t.Context(), h.queue, 4, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		for _, j := range jobs {
			got = append(got, j.Group)
			if !strings.Contains(string(j.Message), j.Group) {
				t.Fatalf("group %q of %s", j.Group, j.Message)
			}
		}
	}
	if want := []string{"big", "small", "big", "small", "big", "small", "big", "big"}; !slices.Equal(got, want) {
		t.Fatalf("groups %v, want %v", got, want)
	}
}

// The jobs of the groups left out stay as they are, and the others go on.
func contractLeaveOut(t *testing.T, h harness) {
	sendGroups(t, h, "a", "a", "b", "b", "c", "")
	claim := func(limit int, leaveOut ...string) (got []string) {
		jobs, err := h.q.ClaimExcept(t.Context(), h.queue, limit, time.Minute, leaveOut)
		if err != nil {
			t.Fatal(err)
		}
		for _, j := range jobs {
			if j.Attempt != 1 {
				t.Fatalf("attempt %d", j.Attempt)
			}
			got = append(got, j.Group)
		}
		return got
	}
	if got := claim(9, "b", "no such group", "b"); !slices.Equal(got, []string{"a", "c", "", "a"}) {
		t.Fatalf("without b: %q", got)
	}
	if got := claim(9, "b"); len(got) != 0 {
		t.Fatalf("nothing but b is left: %q", got)
	}
	if got := claim(9, "", "a"); !slices.Equal(got, []string{"b", "b"}) {
		t.Fatalf("b: %q", got)
	}
}

// A job given back to be tried again does not wait for all those never claimed, nor they for
// it: they are taken by turns.
func contractTurns(t *testing.T, h harness) {
	sendGroups(t, h, slices.Repeat([]string{"a"}, 6)...)
	first, err := h.q.Claim(t.Context(), h.queue, 3, time.Minute)
	if err != nil || len(first) != 3 {
		t.Fatalf("claim: %v, %v", first, err)
	}
	for _, j := range first {
		if ok, _ := h.q.Release(t.Context(), j.Claim, 0); !ok {
			t.Fatal("release")
		}
	}
	h.pass() // past the second between two looks for the jobs claimed before
	again, err := h.q.Claim(t.Context(), h.queue, 6, time.Minute)
	if err != nil || len(again) != 6 {
		t.Fatalf("claim: %v, %v", again, err)
	}
	var attempts []int
	for _, j := range again {
		attempts = append(attempts, j.Attempt)
	}
	if want := []int{2, 1, 2, 1, 2, 1}; !slices.Equal(attempts, want) {
		t.Fatalf("attempts %v, want %v", attempts, want)
	}
}

// A group no index or jsonb would take is refused before the job ends, which then runs again.
func TestPostgresRefusesAGroupItCannotKeep(t *testing.T) {
	h := postgresHarness(t)
	sendGroups(t, h, "a")
	j := claimOne(t, h)
	for _, group := range []string{strings.Repeat("x", 201), "a\x00b", "a\xffb"} {
		if ok, err := h.q.Complete(t.Context(), j.Claim, Outgoing{Queue: h.queue, Message: json.RawMessage(`{}`), Group: group}); ok || err == nil {
			t.Errorf("complete with the group %q: %v, %v", group, ok, err)
		}
	}
	if ok, err := h.q.DeadLetter(t.Context(), j.Claim, "refused"); !ok || err != nil {
		t.Fatalf("dead-letter: %v, %v", ok, err)
	}
	// The letter keeps the group, for a redrive to put the job back in it.
	letters, err := h.q.Claim(t.Context(), h.queue+DeadLetterSuffix, 1, time.Minute)
	if err != nil || len(letters) != 1 || letters[0].Group != "a" {
		t.Fatalf("letters %+v, %v", letters, err)
	}
}

// After a slow claim, the next ones start where the jobs begin, for a while: a job that appears
// before that, its sender late to commit, is taken once the claims look at all of them again.
func TestPostgresClaimsStartWhereTheJobsBegin(t *testing.T) {
	h := postgresHarness(t)
	p := h.q.(*Postgres)
	sendGroups(t, h, "a", "a", "a")
	c, err := p.cursorOf(h.queue)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := p.Pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	c.at.look(t.Context(), conn, time.Now().Add(-time.Minute)) // a claim of a minute
	conn.Release()
	if wait := time.Until(c.at.boundedUntil); wait > longestBound || wait < longestBound/2 || c.at.freshAbove == unbounded {
		t.Fatalf("bounded for %v above %s", wait, c.at.freshAbove)
	}
	if _, err := p.Pool.Exec(t.Context(), `insert into `+c.at.table+` (vt, headers, message)
		values (now() - interval '1 hour', '{"x-pgmq-group": "late"}', '{}')`); err != nil {
		t.Fatal(err)
	}
	groups := func() (out []string) {
		jobs, err := h.q.Claim(t.Context(), h.queue, 2, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		for _, j := range jobs {
			out = append(out, j.Group)
		}
		return out
	}
	c.at.boundedUntil = time.Now().Add(time.Hour) // whatever the machine takes
	if got := groups(); !slices.Equal(got, []string{"a", "a"}) {
		t.Fatalf("while bounded: %v", got)
	}
	c.at.boundedUntil = time.Time{}
	if got := groups(); !slices.Equal(got, []string{"late", "a"}) {
		t.Fatalf("once it looks at all of them: %v", got)
	}
}

// The leases of the jobs claimed before end at different moments, never sooner than asked for:
// those the claim gives, and those renewed (#903). Counted by PostgreSQL: how long this test takes
// changes nothing.
func TestPostgresLeasesOfRetriesDoNotEndTogether(t *testing.T) {
	h := postgresHarness(t)
	p := h.q.(*Postgres)
	table, _, _ := tables(h.queue)
	sendGroups(t, h, slices.Repeat([]string{"a"}, 30)...)
	leases := func() (least, most float64, moments int) {
		if err := p.Pool.QueryRow(t.Context(), `select min(lease), max(lease), count(distinct round(lease))
			from (select extract(epoch from vt - last_read_at)::float8 as lease from `+table+`) as leases`).
			Scan(&least, &most, &moments); err != nil {
			t.Fatal(err)
		}
		return least, most, moments
	}
	// What is left of a lease right after its renewal: more than the lease only if it is longer.
	renewed := func(jobs []ClaimedJob) (most float64) {
		for _, j := range jobs {
			if ok, err := h.q.Extend(t.Context(), j.Claim, time.Minute); !ok || err != nil {
				t.Fatalf("extend: %v, %v", ok, err)
			}
			var left float64
			if err := p.Pool.QueryRow(t.Context(), `select extract(epoch from vt - clock_timestamp())::float8 from `+table+
				` where msg_id::text = $1`, j.ID).Scan(&left); err != nil {
				t.Fatal(err)
			}
			most = max(most, left)
		}
		return most
	}

	first := claimFor(t, h, 30)
	if least, most, _ := leases(); least < 59.9 || most > 60.1 {
		t.Fatalf("first leases of a minute last from %v to %v s", least, most)
	}
	if most := renewed(first); most > 60 {
		t.Fatalf("a first lease of a minute was renewed for %v s", most)
	}
	for _, j := range first {
		if ok, err := h.q.Release(t.Context(), j.Claim, 0); !ok || err != nil {
			t.Fatalf("release: %v, %v", ok, err)
		}
	}
	h.pass()
	again := claimFor(t, h, 30)
	if least, most, moments := leases(); least < 59.9 || most > 120.1 || moments < 8 {
		t.Fatalf("the leases of retries last from %v to %v s, and end at %d moments", least, most, moments)
	}
	if most := renewed(again); most < 65 || most > 120 {
		t.Fatalf("the leases of retries were renewed for %v s at most", most)
	}
}

// A claim waits for the one under way no longer than it may.
func TestPostgresClaimWaitsNoLongerThanItsContext(t *testing.T) {
	h := postgresHarness(t)
	c, err := h.q.(*Postgres).cursorOf(h.queue)
	if err != nil {
		t.Fatal(err)
	}
	c.turn <- struct{}{} // a claim under way, its database silent
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := h.q.Claim(ctx, h.queue, 1, time.Minute); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v", err)
	}
}

// A job deferred because its endpoint was busy comes back when its delay is over: it does not go
// behind all those sent since, though its attempt is not counted.
func contractDeferredTurn(t *testing.T, h harness) {
	sendGroups(t, h, slices.Repeat([]string{"a"}, 30)...)
	first := claimFor(t, h, 1)[0]
	if ok, err := h.q.Defer(t.Context(), first.Claim, 500*time.Millisecond); !ok || err != nil {
		t.Fatalf("defer: %v, %v", ok, err)
	}
	h.pass() // past its delay, and past the second between two looks for the jobs claimed before
	again := claimFor(t, h, 2)
	if again[0].ID != first.ID || again[0].Attempt != 1 || again[1].ID == first.ID {
		t.Fatalf("claimed %+v then %+v; want the deferred job %s first, its attempt not counted", again[0].Claim, again[1].Claim, first.ID)
	}
}

// claimFor claims n jobs, for a minute.
func claimFor(t *testing.T, h harness, n int) []ClaimedJob {
	t.Helper()
	jobs, err := h.q.Claim(t.Context(), h.queue, n, time.Minute)
	if err != nil || len(jobs) != n {
		t.Fatalf("claim: %v, %v", jobs, err)
	}
	return jobs
}

// What a claim costs does not grow with the jobs that are not ready, with the plan PostgreSQL
// keeps for a prepared statement, as pgx uses.
func TestPostgresClaimReadsAFewPagesWhateverWaits(t *testing.T) {
	h := postgresHarness(t)
	p := h.q.(*Postgres)
	table, _, _ := tables(h.queue)
	if _, err := p.Pool.Exec(t.Context(), `insert into `+table+` (vt, read_ct, last_read_at, headers, message)
		select now() + interval '1 hour', g % 2, case when g % 2 = 1 then now() end, '{"x-pgmq-group": "down"}', '{}' from generate_series(1, 20000) g`); err != nil {
		t.Fatal(err)
	}
	// As many that are ready, for an endpoint that has all it takes at once.
	if _, err := p.Pool.Exec(t.Context(), `insert into `+table+` (vt, headers, message)
		select now() - interval '1 hour', '{"x-pgmq-group": "full"}', '{}' from generate_series(1, 20000) g`); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Pool.Exec(t.Context(), `insert into `+table+` (vt, headers, message)
		values (now(), '{"x-pgmq-group": "up"}', '{}')`); err != nil {
		t.Fatal(err)
	}
	// The gauges neither read the table: as many pages as jobs they count.
	if s, err := h.q.Stats(t.Context(), h.queue); err != nil || s.Depth < countCap || s.InFlight != countCap || s.OldestAgeSeconds < 3600 {
		t.Fatalf("stats %+v, %v", s, err)
	}
	conn, err := p.Pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	for _, statement := range []string{
		"set plan_cache_mode = force_generic_plan",
		"prepare one_claim as " + claimStatement(table),
	} {
		if _, err := conn.Exec(t.Context(), statement, pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { _ = conn.Conn().Close(context.Background()) }()
	var plan []struct {
		Plan struct {
			Hit  int     `json:"Shared Hit Blocks"`
			Read int     `json:"Shared Read Blocks"`
			Rows float64 `json:"Actual Rows"`
		}
	}
	var text string
	if err := conn.QueryRow(t.Context(), `explain (analyze, buffers, format json)
		execute one_claim(60, array['', 'down!'], array['down', chr(1114111)], array['', 'full!'], array['full', chr(1114111)],
			'-infinity', '-infinity', true)`, pgx.QueryExecModeSimpleProtocol).Scan(&text); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(text), &plan); err != nil {
		t.Fatal(err)
	}
	if got := plan[0].Plan; got.Rows != 1 || got.Hit+got.Read > 150 {
		t.Fatalf("a claim took %v jobs and read %d pages", got.Rows, got.Hit+got.Read)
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
