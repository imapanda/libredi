package lease

import (
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// A replica is there for what it announces as long as its connection lives: one that stops, or whose
// connection breaks, is not, until it announces it again on a new one.
func TestPresenceLastsAsLongAsTheReplica(t *testing.T) {
	cfg, replica := testReplicas(t)
	cfg.RuntimeParams["application_name"] = fmt.Sprintf("presence-%d", time.Now().UnixNano())
	a, b := &Presence{Leases: replica()}, &Presence{Leases: &Postgres{Config: testConfig(t)}}
	defer b.Leases.Close()
	ctx := t.Context()
	// The leases are on the same connection: what is announced changes nothing for them.
	if ok, err := a.Leases.Acquire(ctx, "test:lease", "a/1", time.Minute); err != nil || !ok {
		t.Fatal(ok, err)
	}
	name := "test:" + cfg.RuntimeParams["application_name"]
	see := func(when string, want bool) {
		t.Helper()
		for _, p := range []*Presence{a, b} {
			if there, err := p.Present(ctx, name); err != nil || there != want {
				t.Fatalf("%s: there %v, %v, want %v", when, there, err, want)
			}
		}
	}
	announce := func(p *Presence, names ...string) {
		t.Helper()
		if err := p.Announce(ctx, names...); err != nil {
			t.Fatal(err)
		}
	}
	see("before anything", false)
	announce(b, name+":other")
	see("with a replica for something else", false)
	for range 3 { // again and again, as the service does
		announce(a, name, name+":too")
	}
	see("announced", true)
	announce(a, name+":too")
	see("announced no more", false) // at once, however many times it was
	announce(a, name)
	see("announced again", true)
	if ok, err := a.Leases.Renew(ctx, "test:lease", "a/1", time.Minute); err != nil || !ok {
		t.Errorf("a lease on the same connection: %v, %v", ok, err)
	}

	admin, err := pgx.ConnectConfig(ctx, testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(ctx) }()
	if _, err := admin.Exec(ctx, "select pg_terminate_backend(pid, 5000) from pg_stat_activity where application_name = $1", cfg.RuntimeParams["application_name"]); err != nil {
		t.Fatal(err)
	}
	if there, err := b.Present(ctx, name); err != nil || there {
		t.Fatalf("its connection broken: there %v, %v", there, err)
	}
	announce(a, name) // it notices, and says it again on the next connection
	see("on a new connection", true)
	a.Leases.Close()
	// The server frees the locks as it ends the session, a moment after the client left.
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		there, err := b.Present(ctx, name)
		if err != nil {
			t.Fatal(err)
		}
		if !there {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("still there once the replica stopped")
		}
	}
}
