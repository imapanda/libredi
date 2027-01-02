package lease

import (
	"context"
	"net"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// A database that accepts the connection and never answers (a partition, a host that hangs) must
// not hold an endpoint: the poll fails, and the next one tries again (#610).
func TestPostgresAcquireGivesUpOnASilentDatabase(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			conn, err := ln.Accept() // and nothing more
			if err != nil {
				return
			}
			defer func() { _ = conn.Close() }()
		}
	}()
	cfg, err := pgx.ParseConfig("postgres://u:pw@" + ln.Addr().String() + "/x?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	p := &Postgres{Config: cfg, AcquireTimeout: 200 * time.Millisecond}
	done := make(chan error, 1)
	go func() {
		done <- Hold(t.Context(), p, "k", "r1", time.Minute, func(context.Context, *Held) error { return nil })
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a lease taken from a database that never answered")
		}
	case <-time.After(30 * time.Second):
		t.Fatal("still waiting for a database that never answers")
	}
}
