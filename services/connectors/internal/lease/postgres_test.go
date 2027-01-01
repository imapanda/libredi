package lease

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// The key mapping must never change: replicas of different versions must agree on it.
func TestLockKeyIsStable(t *testing.T) {
	if got := lockKey("remote:partner-1"); got != lockKey("remote:partner-1") || got == lockKey("remote:partner-2") {
		t.Fatal("lock keys are not a function of the lease key")
	}
	const want = int64(-8516626741159631033) // first 8 bytes of SHA-256, big-endian
	if got := lockKey("remote:partner-1"); got != want {
		t.Fatalf("lockKey changed: got %d, want %d", got, want)
	}
}

// testConfig returns the database of LIBREDI_TEST_DATABASE_URL, or skips the test.
func testConfig(t *testing.T) *pgx.ConnConfig {
	t.Helper()
	url := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL is not set")
	}
	cfg, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestPostgresLeaseIsExclusiveAcrossReplicas(t *testing.T) {
	cfg := testConfig(t)
	a, b := &Postgres{Config: cfg}, &Postgres{Config: cfg}
	ctx := t.Context()
	key := "test:" + t.Name()
	if ok, err := a.Acquire(ctx, key, "a/1", time.Minute); err != nil || !ok {
		t.Fatalf("a: %v, %v", ok, err)
	}
	if ok, err := b.Acquire(ctx, key, "b/1", time.Minute); err != nil || ok {
		t.Fatalf("b acquired a held lease: %v, %v", ok, err)
	}
	// The lease's session notices a dead peer in about a minute, not two hours.
	for setting, want := range map[string]string{"tcp_keepalives_idle": "30", "tcp_keepalives_interval": "10", "tcp_keepalives_count": "3"} {
		var got string
		if err := a.lease("a/1").session.conn.QueryRow(ctx, "select setting from pg_settings where name = $1", setting).Scan(&got); err != nil || got != want {
			t.Errorf("%s = %q, %v; want %s", setting, got, err, want)
		}
	}
	if ok, err := a.Renew(ctx, key, "a/1", time.Minute); err != nil || !ok {
		t.Fatalf("a renew: %v, %v", ok, err)
	}
	if err := a.Release(ctx, key, "a/1"); err != nil {
		t.Fatal(err)
	}
	if ok, err := b.Acquire(ctx, key, "b/1", time.Minute); err != nil || !ok {
		t.Fatalf("b after release: %v, %v", ok, err)
	}
	_ = b.Release(ctx, key, "b/1")
}

// When the holder's session ends (connection lost, backend killed), the lock is free and
// the holder's next Renew reports the lease lost.
func TestPostgresLeaseIsLostWithItsConnection(t *testing.T) {
	cfg := testConfig(t)
	a, b := &Postgres{Config: cfg}, &Postgres{Config: cfg}
	ctx := t.Context()
	key := "test:" + t.Name()
	if ok, err := a.Acquire(ctx, key, "a/1", time.Minute); err != nil || !ok {
		t.Fatalf("a: %v, %v", ok, err)
	}
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(ctx) }()
	pid := a.lease("a/1").session.conn.PgConn().PID()
	if _, err := admin.Exec(ctx, "select pg_terminate_backend($1)", pid); err != nil {
		t.Fatal(err)
	}
	if ok, _ := a.Renew(ctx, key, "a/1", time.Minute); ok {
		t.Fatal("renewed a lease whose connection is gone")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		ok, err := b.Acquire(ctx, key, "b/1", time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the lock outlived its session")
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = b.Release(ctx, key, "b/1")
	_ = a.Release(ctx, key, "a/1")
}

func TestHoldOnPostgresStopsTheWorkWhenTheSessionDies(t *testing.T) {
	cfg := testConfig(t)
	p := &Postgres{Config: cfg}
	admin, err := pgx.ConnectConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(context.Background()) }()
	err = Hold(t.Context(), p, "test:"+t.Name(), "r1", 300*time.Millisecond, func(ctx context.Context, h *Held) error {
		if err := h.Confirm(ctx); err != nil {
			t.Errorf("Confirm while held: %v", err)
		}
		p.mu.Lock()
		var pid uint32
		for _, l := range p.leases {
			pid = l.session.conn.PgConn().PID()
		}
		p.mu.Unlock()
		if _, err := admin.Exec(ctx, "select pg_terminate_backend($1)", pid); err != nil {
			t.Error(err)
		}
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrLost) {
		t.Fatalf("got %v, want ErrLost", err)
	}
}

// countStatements counts what a connection sends.
type countStatements struct{ atomic.Int64 }

func (c *countStatements) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.Add(1)
	return ctx
}

func (c *countStatements) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// A replica with hundreds of endpoints holds their leases on one connection, each on its own: one
// renewed, released or refused changes nothing for the others. Two holders in one replica exclude
// each other, which PostgreSQL alone would not say of one session.
func TestPostgresHoldsEveryLeaseOnOneConnection(t *testing.T) {
	const endpoints = 300
	cfg := testConfig(t)
	cfg.RuntimeParams["application_name"] = "lease-test-" + t.Name()
	var statements countStatements
	cfg.Tracer = &statements
	a, b := &Postgres{Config: cfg}, &Postgres{Config: testConfig(t)}
	defer a.Close()
	defer b.Close()
	ctx := t.Context()
	key := func(i int) string { return fmt.Sprintf("test:%s:%d", t.Name(), i) }
	token := func(i int) string { return fmt.Sprintf("a/%d", i) }
	var wg sync.WaitGroup
	for i := range endpoints {
		wg.Go(func() {
			if ok, err := a.Acquire(ctx, key(i), token(i), time.Minute); err != nil || !ok {
				t.Errorf("lease %d: %v, %v", i, ok, err)
			}
		})
	}
	wg.Wait()
	var connections int
	admin, err := pgx.ConnectConfig(ctx, testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(context.Background()) }()
	count := func() int {
		t.Helper()
		if err := admin.QueryRow(ctx, "select count(*) from pg_stat_activity where application_name = $1", cfg.RuntimeParams["application_name"]).Scan(&connections); err != nil {
			t.Fatal(err)
		}
		return connections
	}
	if n := count(); n != 1 {
		t.Fatalf("%d connections for %d leases, want one", n, endpoints)
	}
	if ok, err := a.Acquire(ctx, key(7), "a/again", time.Minute); err != nil || ok {
		t.Errorf("a second holder in the same replica: %v, %v", ok, err)
	}
	if ok, err := b.Acquire(ctx, key(7), "b/1", time.Minute); err != nil || ok {
		t.Errorf("another replica: %v, %v", ok, err)
	}
	if err := a.Release(ctx, key(7), token(7)); err != nil {
		t.Fatal(err)
	}
	if ok, err := b.Acquire(ctx, key(7), "b/1", time.Minute); err != nil || !ok {
		t.Errorf("another replica, once released: %v, %v", ok, err)
	}
	// A caller that gives up in the middle of its call takes no one's lease away.
	for i := range 50 {
		wg.Go(func() {
			impatient, cancel := context.WithTimeout(ctx, time.Duration(i)*100*time.Microsecond)
			defer cancel()
			_, _ = a.Renew(impatient, key(i+100), token(i+100), time.Minute)
		})
	}
	wg.Wait()
	for i := range endpoints {
		if ok, err := a.Renew(ctx, key(i), token(i), time.Minute); err != nil || ok != (i != 7) {
			t.Fatalf("lease %d: renewed %v, %v", i, ok, err)
		}
	}
	// A database that takes its time: the renewals of every endpoint at once, which wait for the
	// statement that has the turn, share the answer of the next one.
	a.turn <- struct{}{}
	before := statements.Load()
	var asked, renewed sync.WaitGroup
	for i := range endpoints {
		if i == 7 {
			continue
		}
		asked.Add(1)
		renewed.Go(func() {
			asked.Done()
			if ok, err := a.Renew(ctx, key(i), token(i), time.Minute); err != nil || !ok {
				t.Errorf("lease %d behind a slow statement: %v, %v", i, ok, err)
			}
		})
	}
	asked.Wait()
	time.Sleep(300 * time.Millisecond) // for the last of them to wait
	<-a.turn
	renewed.Wait()
	if n := statements.Load() - before; n > endpoints/10 {
		t.Errorf("%d statements for the renewals of %d leases at once, want them shared", n, endpoints)
	}
	// A lease released by a caller that has no time left is released all the same.
	gone, cancel := context.WithCancel(ctx)
	cancel()
	a.turn <- struct{}{}
	if err := a.Release(gone, key(8), token(8)); err == nil {
		t.Error("released before its turn")
	}
	// Meanwhile nobody holds it: its lock is about to be freed.
	if ok, _ := a.Renew(ctx, key(8), token(8), time.Minute); ok {
		t.Error("renewed once released")
	}
	if ok, err := a.Acquire(ctx, key(8), token(8), time.Minute); ok || err != nil {
		t.Errorf("acquired again before its lock is freed: %v, %v", ok, err)
	}
	<-a.turn
	deadline := time.Now().Add(10 * time.Second)
	for ok := false; !ok; time.Sleep(10 * time.Millisecond) {
		if ok, err = b.Acquire(ctx, key(8), "b/2", time.Minute); err != nil || time.Now().After(deadline) {
			t.Fatalf("another replica, after a release without time: %v, %v", ok, err)
		}
	}
	// The session ends: every lease of it is lost, and the next ones are on a new connection.
	if _, err := admin.Exec(ctx, "select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", cfg.RuntimeParams["application_name"]); err != nil {
		t.Fatal(err)
	}
	for _, i := range []int{1, 2, 299} {
		if ok, _ := a.Renew(ctx, key(i), token(i), time.Minute); ok {
			t.Errorf("lease %d outlived its session", i)
		}
	}
	deadline = time.Now().Add(10 * time.Second)
	for ok := false; !ok; {
		if ok, err = a.Acquire(ctx, key(1), "a/after", time.Minute); err != nil || time.Now().After(deadline) {
			t.Fatalf("after the session ended: %v, %v", ok, err)
		}
	}
	if n := count(); n != 1 {
		t.Errorf("%d connections after the session ended, want one", n)
	}
}

// Once closed, the leases end and none is taken: nobody would end a new session.
func TestPostgresTakesNoLeaseOnceClosed(t *testing.T) {
	a := &Postgres{Config: testConfig(t)}
	ctx := t.Context()
	key := "test:" + t.Name()
	if ok, err := a.Acquire(ctx, key, "a/1", time.Minute); err != nil || !ok {
		t.Fatal(ok, err)
	}
	a.Close()
	if ok, _ := a.Renew(ctx, key, "a/1", time.Minute); ok {
		t.Error("a lease outlived Close")
	}
	if ok, err := a.Acquire(ctx, key, "a/2", time.Minute); ok || err == nil {
		t.Errorf("acquired once closed: %v, %v", ok, err)
	}
	(&Postgres{Config: testConfig(t)}).Close() // one that never connected
}
