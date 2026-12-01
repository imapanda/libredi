package lease

import (
	"context"
	"errors"
	"os"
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
		if err := a.lease("a/1").conn.QueryRow(ctx, "select setting from pg_settings where name = $1", setting).Scan(&got); err != nil || got != want {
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
	pid := a.lease("a/1").conn.PgConn().PID()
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
			pid = l.conn.PgConn().PID()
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
