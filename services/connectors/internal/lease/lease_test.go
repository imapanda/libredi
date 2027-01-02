package lease

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/guard"
)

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

func TestMemoryLeaseExpiresAndChangesHands(t *testing.T) {
	c := &clock{now: time.Unix(0, 0)}
	m := &Memory{Now: c.Now}
	ctx := t.Context()
	if ok, _ := m.Acquire(ctx, "k", "a", time.Minute); !ok {
		t.Fatal("a could not acquire a free lease")
	}
	if ok, _ := m.Acquire(ctx, "k", "b", time.Minute); ok {
		t.Fatal("b acquired a lease a holds")
	}
	c.Add(time.Minute)
	if ok, _ := m.Renew(ctx, "k", "a", time.Minute); ok {
		t.Fatal("a renewed an expired lease")
	}
	if ok, _ := m.Acquire(ctx, "k", "b", time.Minute); !ok {
		t.Fatal("b could not take an expired lease")
	}
	_ = m.Release(ctx, "k", "a") // not a's any more: no effect
	if ok, _ := m.Acquire(ctx, "k", "a", time.Minute); ok {
		t.Fatal("a's release freed b's lease")
	}
	_ = m.Release(ctx, "k", "b")
	if ok, _ := m.Acquire(ctx, "k", "a", time.Minute); !ok {
		t.Fatal("released lease not free")
	}
}

func TestHoldRunsOnlyForTheHolder(t *testing.T) {
	m := &Memory{}
	err := Hold(t.Context(), m, "k", "a", time.Minute, func(ctx context.Context, _ *Held) error {
		if err := Hold(ctx, m, "k", "a", time.Minute, func(context.Context, *Held) error {
			t.Error("a second hold by the same replica ran")
			return nil
		}); !errors.Is(err, ErrHeld) {
			t.Errorf("got %v, want ErrHeld", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if ok, _ := m.Acquire(t.Context(), "k", "b", time.Minute); !ok {
		t.Fatal("Hold did not release the lease")
	}
	if err := Hold(t.Context(), m, "k2", "", time.Minute, func(context.Context, *Held) error { return nil }); err == nil {
		t.Fatal("empty owner accepted")
	}
}

func TestHoldCancelsWorkWhenTheLeaseIsLost(t *testing.T) {
	m := &Memory{}
	err := Hold(t.Context(), m, "k", "a", 30*time.Millisecond, func(ctx context.Context, h *Held) error {
		m.mu.Lock()
		delete(m.leases, "k") // expired, then
		m.mu.Unlock()
		_, _ = m.Acquire(ctx, "k", "b", time.Minute) // b takes it
		if err := h.Confirm(ctx); !errors.Is(err, ErrLost) {
			t.Errorf("Confirm: got %v, want ErrLost", err)
		}
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrLost) {
		t.Fatalf("got %v, want ErrLost", err)
	}
}

// flaky fails every renewal: the work stops before the lease can expire unnoticed.
type flaky struct{ Memory }

func (f *flaky) Renew(context.Context, string, string, time.Duration) (bool, error) {
	return false, errors.New("database unreachable")
}

func TestHoldCancelsWorkWhenRenewalsKeepFailing(t *testing.T) {
	f := &flaky{}
	start := time.Now()
	err := Hold(t.Context(), f, "k", "a", 60*time.Millisecond, func(ctx context.Context, _ *Held) error {
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrLost) || time.Since(start) > time.Second {
		t.Fatalf("got %v after %v, want ErrLost within the TTL", err, time.Since(start))
	}
}

// A bug met under a lease is the error of that work: the process goes on, and the lease is free for
// the next poll.
func TestHoldGivesBackTheLeaseOfWorkThatPanics(t *testing.T) {
	m := &Memory{}
	err := Hold(t.Context(), m, "k", "a", time.Minute, func(context.Context, *Held) error { panic("a bug") })
	var bug *guard.Panic
	if !errors.As(err, &bug) {
		t.Fatalf("got %v, want the panic as an error", err)
	}
	if ok, _ := m.Acquire(t.Context(), "k", "b", time.Minute); !ok {
		t.Error("the lease is still held")
	}
}
