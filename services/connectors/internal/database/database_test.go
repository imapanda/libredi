package database

import (
	"context"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgproto3"

	"github.com/imapanda/libredi/services/connectors/internal/lease"
)

// fakePostgres is a server that lets pgx connect, and does with each statement what the test says.
type fakePostgres struct {
	listener net.Listener
	silent   atomic.Bool // accepts a connection and never greets it
	hang     atomic.Bool // never answers a statement
	mu       sync.Mutex
	open     map[net.Conn]struct{}
	params   map[string]string // of the last connection
}

func startFake(t *testing.T) *fakePostgres {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakePostgres{listener: l, open: map[net.Conn]struct{}{}}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			f.mu.Lock()
			f.open[c] = struct{}{}
			f.mu.Unlock()
			go f.serve(c)
		}
	}()
	t.Cleanup(func() {
		_ = l.Close()
		f.mu.Lock()
		defer f.mu.Unlock()
		for c := range f.open {
			_ = c.Close()
		}
	})
	return f
}

func (f *fakePostgres) dsn() string {
	return "postgres://test:test@" + f.listener.Addr().String() + "/test?sslmode=disable"
}

// recover makes the server answer again. As one that is started again, it ends the connections it
// had, which pgx otherwise keeps for up to 15 s to ask for the end of their statement.
func (f *fakePostgres) recover() {
	f.hang.Store(false)
	f.mu.Lock()
	defer f.mu.Unlock()
	for c := range f.open {
		_ = c.Close()
	}
}

func (f *fakePostgres) serve(c net.Conn) {
	defer func() {
		_ = c.Close()
		f.mu.Lock()
		delete(f.open, c)
		f.mu.Unlock()
	}()
	b := pgproto3.NewBackend(c, c)
	start, err := b.ReceiveStartupMessage()
	if err != nil {
		return
	}
	if m, ok := start.(*pgproto3.StartupMessage); ok {
		f.mu.Lock()
		f.params = m.Parameters
		f.mu.Unlock()
	}
	if !f.silent.Load() {
		b.Send(&pgproto3.AuthenticationOk{})
		b.Send(&pgproto3.ParameterStatus{Name: "standard_conforming_strings", Value: "on"})
		b.Send(&pgproto3.ParameterStatus{Name: "client_encoding", Value: "UTF8"})
		b.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
		if b.Flush() != nil {
			return
		}
	}
	for {
		message, err := b.Receive()
		if err != nil {
			return
		}
		if f.hang.Load() {
			continue
		}
		// Every statement gives no row: the simple protocol, and the extended one pgx uses for a
		// statement with a result.
		switch m := message.(type) {
		case *pgproto3.Parse:
			b.Send(&pgproto3.ParseComplete{})
		case *pgproto3.Describe:
			if m.ObjectType == 'S' {
				b.Send(&pgproto3.ParameterDescription{})
			}
			b.Send(&pgproto3.NoData{})
		case *pgproto3.Bind:
			b.Send(&pgproto3.BindComplete{})
		case *pgproto3.Execute:
			b.Send(&pgproto3.CommandComplete{CommandTag: []byte("SELECT 0")})
		case *pgproto3.Query:
			b.Send(&pgproto3.CommandComplete{CommandTag: []byte("SELECT 0")})
			b.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
			if b.Flush() != nil {
				return
			}
		case *pgproto3.Sync:
			b.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
			if b.Flush() != nil {
				return
			}
		}
	}
}

var short = Limits{Connect: 100 * time.Millisecond, Statement: 50 * time.Millisecond, Margin: 50 * time.Millisecond}

// failsWithin runs f, without any deadline of its caller, and checks that it fails soon.
func failsWithin(t *testing.T, limit time.Duration, f func(ctx context.Context) error) error {
	t.Helper()
	started := time.Now()
	failed := make(chan error, 1)
	go func() { failed <- f(context.Background()) }()
	select {
	case err := <-failed:
		if err == nil {
			t.Fatal("it did not fail")
		}
		return err
	case <-time.After(limit):
		t.Fatalf("still waiting after %v", time.Since(started))
		return nil
	}
}

func TestStatementThatIsNeverAnsweredEnds(t *testing.T) {
	f := startFake(t)
	pool, err := Open(t.Context(), f.dsn(), 3, short)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if _, err := pool.Exec(t.Context(), "select 1"); err != nil {
		t.Fatalf("a server that answers: %v", err)
	}
	f.hang.Store(true)
	for name, run := range map[string]func(context.Context) error{
		"exec": func(ctx context.Context) error { _, err := pool.Exec(ctx, "select stuck"); return err },
		"row": func(ctx context.Context) error {
			var n int
			return pool.QueryRow(ctx, "select stuck").Scan(&n)
		},
		"transaction": func(ctx context.Context) error {
			return pgx.BeginFunc(ctx, pool, func(pgx.Tx) error { return nil })
		},
	} {
		if err := failsWithin(t, 5*time.Second, run); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: %v, want a deadline exceeded", name, err)
		}
	}
	// The three connections of the pool were stuck: they were dropped, not given to the next ones.
	f.recover()
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err = pool.Exec(t.Context(), "select 1"); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the server answers again, and the pool does not: %v", err)
		}
	}
}

func TestServerThatNeverGreetsIsGivenUp(t *testing.T) {
	f := startFake(t)
	f.silent.Store(true)
	pool, err := Open(t.Context(), f.dsn(), 1, short)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	_ = failsWithin(t, 5*time.Second, func(ctx context.Context) error { _, err := pool.Exec(ctx, "select 1"); return err })

	// The same for a connection without a pool, as a lease holds.
	cfg, err := pgx.ParseConfig(f.dsn())
	if err != nil {
		t.Fatal(err)
	}
	Configure(cfg, short)
	_ = failsWithin(t, 5*time.Second, func(ctx context.Context) error { _, err := pgx.ConnectConfig(ctx, cfg); return err })
}

// A poll takes the lease of its endpoint first, on a connection of its own.
func TestLeaseOfADatabaseThatHangsIsGivenUp(t *testing.T) {
	f := startFake(t)
	f.hang.Store(true)
	cfg, err := pgx.ParseConfig(f.dsn())
	if err != nil {
		t.Fatal(err)
	}
	Configure(cfg, short)
	leases := &lease.Postgres{Config: cfg}
	err = failsWithin(t, 5*time.Second, func(ctx context.Context) error {
		return lease.Hold(ctx, leases, "sftp:partner", "replica", time.Minute, func(context.Context, *lease.Held) error {
			t.Error("the poll ran without its lease")
			return nil
		})
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("%v, want a deadline exceeded", err)
	}
}

func TestWaitForAFreeConnectionEnds(t *testing.T) {
	f := startFake(t)
	pool, err := Open(t.Context(), f.dsn(), 1, short)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	held, err := pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	// Held for longer than the wait: the limit is the wait's, not the connection's.
	_ = failsWithin(t, 5*time.Second, func(ctx context.Context) error { _, err := pool.Exec(ctx, "select 1"); return err })
	if _, err := held.Exec(t.Context(), "select 1"); err != nil {
		t.Fatalf("the connection held still works: %v", err)
	}
	held.Release()
	if _, err := pool.Exec(t.Context(), "select 1"); err != nil {
		t.Fatal(err)
	}
}

func TestPoolHasTheSizeAsked(t *testing.T) {
	// A pool connects lazily: no server is needed to read its size.
	pool, err := Open(t.Context(), "postgres://libredi:not-a-password@127.0.0.1:1/libredi", 6, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if got := pool.Config().MaxConns; got != 6 {
		t.Errorf("MaxConns = %d, want 6", got)
	}
}

func TestPostgresIsToldTheLimits(t *testing.T) {
	f := startFake(t)
	open := func(dsn string) map[string]string {
		pool, err := Open(t.Context(), dsn, 1, Limits{})
		if err != nil {
			t.Fatal(err)
		}
		defer pool.Close()
		if _, err := pool.Exec(t.Context(), "select 1"); err != nil {
			t.Fatal(err)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.params
	}
	params := open(f.dsn())
	if params["statement_timeout"] != "30000" || params["idle_in_transaction_session_timeout"] != "60000" {
		t.Errorf("session settings %v", params)
	}
	if params := open(f.dsn() + "&statement_timeout=5000"); params["statement_timeout"] != "5000" {
		t.Errorf("the statement_timeout of the connection string was not kept: %v", params)
	}
}
