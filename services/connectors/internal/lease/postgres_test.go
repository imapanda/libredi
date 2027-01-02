package lease

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/imapanda/libredi/services/connectors/internal/lease/leasetest"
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

// testReplicas returns the database, and a function that makes the lease of a replica.
func testReplicas(t *testing.T) (*pgx.ConnConfig, func() *Postgres) {
	t.Helper()
	cfg := testConfig(t)
	schema := leasetest.Schema(t, cfg)
	return cfg, func() *Postgres {
		p := &Postgres{Config: cfg, Schema: schema}
		t.Cleanup(p.Close)
		return p
	}
}

func TestPostgresLeaseIsExclusiveAcrossReplicas(t *testing.T) {
	_, replica := testReplicas(t)
	a, b := replica(), replica()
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
		if err := a.conn.QueryRow(ctx, "select setting from pg_settings where name = $1", setting).Scan(&got); err != nil || got != want {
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
	cfg, replica := testReplicas(t)
	a, b := replica(), replica()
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
	pid := a.conn.PgConn().PID()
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

// #874: after a restart of PostgreSQL, the first call finds the connection broken, and goes on with
// another: a poll is not lost for it. What was held before is lost all the same.
func TestTheFirstCallAfterABrokenConnectionSucceeds(t *testing.T) {
	cfg, replica := testReplicas(t)
	ctx := t.Context()
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(ctx) }()
	for name, call := range map[string]func(p *Postgres, key string) error{
		"Acquire": func(p *Postgres, key string) error {
			ok, err := p.Acquire(ctx, key, "a/2", time.Minute)
			if err == nil && !ok {
				return errors.New("not acquired")
			}
			return err
		},
		"DueIn":  func(p *Postgres, key string) error { _, err := p.DueIn(ctx, key, "a"); return err },
		"Hasten": func(p *Postgres, key string) error { return p.Hasten(ctx, key, time.Minute) },
	} {
		p := replica()
		if ok, err := p.Acquire(ctx, "test:"+name, "a/1", time.Minute); err != nil || !ok {
			t.Fatal(ok, err)
		}
		if _, err := admin.Exec(ctx, "select pg_terminate_backend($1, 5000)", p.conn.PgConn().PID()); err != nil {
			t.Fatal(err)
		}
		if err := call(p, "test:other:"+name); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if ok, _ := p.Renew(ctx, "test:"+name, "a/1", time.Minute); ok {
			t.Errorf("%s: a lease outlived its connection", name)
		}
	}
}

func TestHoldOnPostgresStopsTheWorkWhenTheSessionDies(t *testing.T) {
	cfg, replica := testReplicas(t)
	p := replica()
	admin, err := pgx.ConnectConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(context.Background()) }()
	err = Hold(t.Context(), p, "test:"+t.Name(), "r1", 300*time.Millisecond, func(ctx context.Context, h *Held) error {
		if err := h.Confirm(ctx); err != nil {
			t.Errorf("Confirm while held: %v", err)
		}
		if _, err := admin.Exec(ctx, "select pg_terminate_backend($1)", p.conn.PgConn().PID()); err != nil {
			t.Error(err)
		}
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrLost) {
		t.Fatalf("got %v, want ErrLost", err)
	}
}

// However many endpoints a replica polls at once, its leases take one connection (#557): a
// connection each would take all those of PostgreSQL with a few hundred partners.
func TestPostgresLeasesShareOneConnection(t *testing.T) {
	cfg, replica := testReplicas(t)
	cfg = cfg.Copy()
	cfg.RuntimeParams["application_name"] = fmt.Sprintf("lease-test-%d", time.Now().UnixNano())
	a, b := replica(), replica()
	a.Config = cfg
	const endpoints = 200
	var wg sync.WaitGroup
	for i := range endpoints {
		wg.Go(func() {
			if ok, err := a.Acquire(t.Context(), fmt.Sprintf("test:%s:%d", t.Name(), i), "a/1", time.Minute); err != nil || !ok {
				t.Errorf("lease %d: %v, %v", i, ok, err)
			}
		})
	}
	wg.Wait()
	var connections int
	if err := b.session(t.Context(), true, func(ctx context.Context, conn *pgx.Conn) error {
		return conn.QueryRow(ctx, "select count(*) from pg_stat_activity where application_name = $1", cfg.RuntimeParams["application_name"]).Scan(&connections)
	}); err != nil || connections != 1 {
		t.Fatalf("%d connections for %d leases, %v; want 1", connections, endpoints, err)
	}
	for i := range endpoints {
		if ok, err := b.Acquire(t.Context(), fmt.Sprintf("test:%s:%d", t.Name(), i), "b/1", time.Minute); err != nil || ok {
			t.Fatalf("lease %d is not exclusive: %v, %v", i, ok, err)
		}
	}
}

// PostgreSQL grants a session lock again to the session that holds it: two holds of one key by one
// replica (a scheduled check and one asked for) must still exclude each other.
func TestPostgresLeaseIsExclusiveWithinAReplica(t *testing.T) {
	_, replica := testReplicas(t)
	a, b := replica(), replica()
	ctx, key := t.Context(), "test:"+t.Name()
	if ok, err := a.Acquire(ctx, key, "a/1", time.Minute); err != nil || !ok {
		t.Fatalf("first: %v, %v", ok, err)
	}
	if ok, err := a.Acquire(ctx, key, "a/2", time.Minute); err != nil || ok {
		t.Fatalf("a second hold of the same replica: %v, %v", ok, err)
	}
	if err := a.Release(ctx, key, "a/2"); err != nil { // not its lease: no effect
		t.Fatal(err)
	}
	if ok, err := b.Acquire(ctx, key, "b/1", time.Minute); err != nil || ok {
		t.Fatalf("the release of another hold freed the lease: %v, %v", ok, err)
	}
	if err := a.Release(ctx, key, "a/1"); err != nil {
		t.Fatal(err)
	}
	if ok, err := b.Acquire(ctx, key, "b/1", time.Minute); err != nil || !ok {
		t.Fatalf("after the release: %v, %v", ok, err)
	}
}

// keepBusy holds the session of p until the function it returns is called.
func keepBusy(t *testing.T, p *Postgres) (free func()) {
	t.Helper()
	busy, end, ended := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		_ = p.session(context.Background(), false, func(context.Context, *pgx.Conn) error {
			close(busy)
			<-end
			return nil
		})
	}()
	<-busy
	return sync.OnceFunc(func() { close(end); <-ended })
}

// The leases of a replica are on one session: a caller whose context ends must not close it, as
// pgx does with the connection of a statement that is cancelled.
func TestACallerThatGivesUpLosesNoOtherLease(t *testing.T) {
	_, replica := testReplicas(t)
	a := replica()
	key := "test:" + t.Name()
	if ok, err := a.Acquire(t.Context(), key, "a/1", time.Minute); err != nil || !ok {
		t.Fatalf("%v, %v", ok, err)
	}
	// One that gives up while it waits for the session.
	free := keepBusy(t, a)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := a.Renew(ctx, key, "a/1", time.Minute); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a renewal that could not wait: %v", err)
	}
	free()
	// One that gives up in the middle of its statement.
	gone, cancelGone := context.WithCancel(t.Context())
	if err := a.session(gone, false, func(ctx context.Context, conn *pgx.Conn) error {
		cancelGone()
		_, err := conn.Exec(ctx, "select pg_sleep(0.05)")
		return err
	}); err != nil {
		t.Fatalf("a statement whose caller gave up: %v", err)
	}
	if ok, err := a.Renew(t.Context(), key, "a/1", time.Minute); err != nil || !ok {
		t.Fatalf("the lease went with a caller that gave up: %v, %v", ok, err)
	}
}

// A lock its holder could not free in time is freed at the next use of the session, whatever it
// is for; the other leases of the replica stay.
func TestALeaseThatCannotBeReleasedInTimeIsFreedLater(t *testing.T) {
	_, replica := testReplicas(t)
	a, b := replica(), replica()
	key, other := "test:"+t.Name(), "test:"+t.Name()+":other"
	for k, token := range map[string]string{key: "a/1", other: "a/2"} {
		if ok, err := a.Acquire(t.Context(), k, token, time.Minute); err != nil || !ok {
			t.Fatalf("%v, %v", ok, err)
		}
	}
	free := keepBusy(t, a)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if err := a.Release(ctx, key, "a/1"); err == nil {
		t.Fatal("a release that did not happen reported no error")
	}
	free()
	if ok, err := a.Renew(t.Context(), other, "a/2", time.Minute); err != nil || !ok {
		t.Fatalf("the other lease: %v, %v", ok, err)
	}
	if ok, err := b.Acquire(t.Context(), key, "b/1", time.Minute); err != nil || !ok {
		t.Fatalf("another replica: %v, %v", ok, err)
	}
	if err := b.Release(t.Context(), key, "b/1"); err != nil {
		t.Fatal(err)
	}
	if ok, err := a.Acquire(t.Context(), key, "a/3", time.Minute); err != nil || !ok {
		t.Fatalf("the replica itself: %v, %v", ok, err)
	}
}

// A turn is over for every replica, by the clock of the database: none works again before the
// wait, the one that did it last comes first, another one a moment later.
func TestWorkOnPostgresRestsForEveryReplica(t *testing.T) {
	cfg, replica := testReplicas(t)
	a, b := replica(), replica()
	ctx := t.Context()
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(context.Background()) }()
	// turn moves the clock of the next turn: seconds from now, for the last replica and for all.
	turn := func(key string, next, open int) {
		t.Helper()
		tag, err := admin.Exec(ctx, "update "+a.table()+` set next_at = now() + make_interval(secs => $2),
			open_at = now() + make_interval(secs => $3) where key = $1`, rowKey(key), next, open)
		if err != nil || tag.RowsAffected() != 1 {
			t.Fatalf("%v, %v", tag, err)
		}
	}
	take := func(name string, p *Postgres, key string, want bool) {
		t.Helper()
		ok, err := p.Acquire(ctx, key, name+"/n", time.Minute)
		if err != nil || ok != want {
			t.Fatalf("%s takes %.20q: %v, %v; want %v", name, key, ok, err, want)
		}
		if ok {
			if err := p.Release(ctx, key, name+"/n"); err != nil {
				t.Fatal(err)
			}
		}
	}
	// A key the column cannot hold as it is goes by its hash.
	for _, key := range []string{"test:" + t.Name(), "folder:/" + strings.Repeat("long/", 200), "folder:/\xff\x00"} {
		if err := Hold(ctx, a, key, "a", time.Minute, func(_ context.Context, h *Held) error {
			h.Rest(time.Hour)
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		take("a", a, key, false)
		take("b", b, key, false)
		for name, want := range map[string]time.Duration{"a": time.Hour, "b": time.Hour + 30*time.Second} {
			if due, err := b.DueIn(ctx, key, name); err != nil || due > want || due < want-5*time.Minute {
				t.Fatalf("due for %s in %v, %v; want %v", name, due, err, want)
			}
		}
		turn(key, -1, 3600)
		take("b", b, key, false)
		take("a", a, key, true)
		turn(key, -2, -1)
		take("b", b, key, true)

		// The clock of the database was set back by an hour: the source does not wait for it.
		turn(key, 3600, 3630)
		if _, err := admin.Exec(ctx, "update "+a.table()+" set ran_at = now() + interval '1 hour' where key = $1", rowKey(key)); err != nil {
			t.Fatal(err)
		}
		take("b", b, key, true)
		if _, err := admin.Exec(ctx, "update "+a.table()+" set ran_at = now() where key = $1", rowKey(key)); err != nil {
			t.Fatal(err)
		}
		take("b", b, key, false)

		// A shorter interval counts from the start of a replica; a longer one changes nothing.
		turn(key, 3600, 3630)
		if err := b.Hasten(ctx, key, 2*time.Hour); err != nil {
			t.Fatal(err)
		}
		if due, err := b.DueIn(ctx, key, "a"); err != nil || due < 30*time.Minute {
			t.Fatalf("a longer interval moved the turn: %v, %v", due, err)
		}
		if err := b.Hasten(ctx, key, time.Minute); err != nil {
			t.Fatal(err)
		}
		if due, err := b.DueIn(ctx, key, "b"); err != nil || due > 90*time.Second {
			t.Fatalf("a shorter interval did not: %v, %v", due, err)
		}
	}
}

// A database that is down answers the other pollers of the replica at once: hundreds of them do
// not each wait for a connection in turn.
func TestADatabaseThatIsDownIsAskedOncePerSecond(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var asked atomic.Int32
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			asked.Add(1)
			_ = conn.Close()
		}
	}()
	t.Cleanup(func() { _ = listener.Close() })
	cfg, err := pgx.ParseConfig("postgres://nobody@" + listener.Addr().String() + "/none?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	p := &Postgres{Config: cfg}
	var wg sync.WaitGroup
	for i := range 100 {
		wg.Go(func() {
			if ok, err := p.Acquire(t.Context(), fmt.Sprint("k", i), "a/1", time.Minute); ok || err == nil {
				t.Errorf("acquired without a database")
			}
		})
	}
	wg.Wait()
	if n := asked.Load(); n > 5 {
		t.Fatalf("asked the database %d times for 100 pollers", n)
	}
}
