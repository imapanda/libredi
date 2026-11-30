package lease

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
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
	err := Hold(t.Context(), m, "k", "a", time.Minute, func(ctx context.Context) error {
		if err := Hold(ctx, m, "k", "b", time.Minute, func(context.Context) error {
			t.Error("b ran while a held the lease")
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
}

func TestHoldCancelsWorkWhenTheLeaseIsLost(t *testing.T) {
	m := &Memory{}
	err := Hold(t.Context(), m, "k", "a", 30*time.Millisecond, func(ctx context.Context) error {
		_ = m.Release(ctx, "k", "a")
		_, _ = m.Acquire(ctx, "k", "b", time.Minute) // b steals it
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrLost) {
		t.Fatalf("got %v, want ErrLost", err)
	}
}
