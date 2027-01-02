package lease

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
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
	var bug *obs.PanicError
	if !errors.As(err, &bug) {
		t.Fatalf("got %v, want the panic as an error", err)
	}
	if ok, _ := m.Acquire(t.Context(), "k", "b", time.Minute); !ok {
		t.Error("the lease is still held")
	}
}

// replicas runs Every for each name on one lease, and returns who did each turn, and when.
type turn struct {
	replica string
	at      time.Duration
}

type replicas struct {
	l     Leaser
	start time.Time
	mu    sync.Mutex
	turns []turn
}

func (r *replicas) run(ctx context.Context, name string, interval time.Duration, work func(ctx context.Context) error) error {
	return Every(ctx, r.l, "k", name, interval, func(ctx context.Context) (time.Duration, error) {
		var wait time.Duration
		err := Hold(ctx, r.l, "k", name, time.Minute, func(ctx context.Context, h *Held) error {
			r.mu.Lock()
			r.turns = append(r.turns, turn{name, time.Since(r.start)})
			r.mu.Unlock()
			err := work(ctx)
			wait = retry.Wait(err, interval)
			h.Rest(wait)
			return err
		})
		if wait == 0 {
			wait = interval
		}
		return wait, err
	})
}

func (r *replicas) done() []turn {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]turn(nil), r.turns...)
}

func TestReplicasShareTheTurnsOfAKey(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		r := &replicas{l: &Memory{}, start: time.Now()}
		var wg sync.WaitGroup
		for _, name := range []string{"a", "b", "c"} {
			wg.Go(func() {
				_ = r.run(ctx, name, 5*time.Minute, func(context.Context) error { time.Sleep(time.Second); return nil })
			})
			time.Sleep(97 * time.Second) // replicas do not start together
		}
		time.Sleep(time.Hour - 3*97*time.Second)
		stop()
		wg.Wait()
		turns := r.done()
		// One every 5 min and 1 s of work, as with one replica: 12 in the hour, not 36.
		if len(turns) != 12 {
			t.Errorf("%d turns in an hour: %v", len(turns), turns)
		}
		for i, turn := range turns {
			// The same replica all along: it remembers its last listing.
			if turn.replica != "a" {
				t.Errorf("turn %d is %s's", i, turn.replica)
			}
			if want := time.Duration(i) * (5*time.Minute + time.Second); turn.at != want {
				t.Errorf("turn %d at %v, want %v", i, turn.at, want)
			}
		}
	})
}

func TestAnotherReplicaTakesTheTurnsOfOneThatStops(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		ctxA, stopA := context.WithCancel(ctx)
		r := &replicas{l: &Memory{}, start: time.Now()}
		var wg sync.WaitGroup
		wg.Go(func() { _ = r.run(ctxA, "a", 5*time.Minute, func(context.Context) error { return nil }) })
		time.Sleep(time.Second)
		wg.Go(func() { _ = r.run(ctx, "b", 5*time.Minute, func(context.Context) error { return nil }) })
		time.Sleep(time.Minute)
		stopA()
		time.Sleep(10 * time.Minute)
		stop()
		wg.Wait()
		want := []turn{{"a", 0}, {"b", 5*time.Minute + 30*time.Second}, {"b", 10*time.Minute + 30*time.Second}}
		if got := r.done(); !slices.Equal(got, want) {
			t.Errorf("turns %v, want %v", got, want)
		}
	})
}

// Work cut by the stop of its replica is not done: it stays due, and another replica takes it as
// soon as it looks, within heldRetry.
func TestWorkCutByAStopIsTakenAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		ctxA, stopA := context.WithCancel(ctx)
		r := &replicas{l: &Memory{}, start: time.Now()}
		var wg sync.WaitGroup
		wg.Go(func() {
			_ = r.run(ctxA, "a", time.Hour, func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() })
		})
		time.Sleep(time.Second)
		wg.Go(func() { _ = r.run(ctx, "b", time.Hour, func(context.Context) error { return nil }) })
		time.Sleep(time.Second)
		stopA()
		time.Sleep(time.Minute)
		stop()
		wg.Wait()
		if got := r.done(); len(got) != 2 || got[1].replica != "b" || got[1].at > heldRetry+time.Second {
			t.Errorf("turns %v", got)
		}
	})
}

// What the intake asked of one replica (Retry-After) holds for all.
func TestEveryReplicaWaitsAsLongAsOneWasAsked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		r := &replicas{l: &Memory{}, start: time.Now()}
		quota := func(context.Context) error { return retry.After(errors.New("quota"), time.Hour) }
		var wg sync.WaitGroup
		for _, name := range []string{"a", "b"} {
			wg.Go(func() { _ = r.run(ctx, name, time.Minute, quota) })
		}
		// Each replica that starts asks for a turn within its interval, as a restart always did;
		// then the wait is everyone's.
		time.Sleep(5 * time.Minute)
		started := len(r.done())
		if started > 2 {
			t.Errorf("turns %v for two replicas that start", r.done())
		}
		time.Sleep(50 * time.Minute)
		if got := r.done(); len(got) != started {
			t.Errorf("turns %v: the wait is one replica's only", got)
		}
		wg.Go(func() { _ = r.run(ctx, "c", time.Minute, quota) })
		time.Sleep(2 * time.Minute)
		stop()
		wg.Wait()
		if got := r.done(); len(got) != started+1 {
			t.Errorf("turns %v: a start did not hasten the next", got)
		}
	})
}

// #874: a replica told to wait for hours looks again every interval: another one started since with
// the limit raised, and is gone.
func TestALongWaitThatWasShortenedIsSeen(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		ctxC, stopC := context.WithCancel(ctx)
		r := &replicas{l: &Memory{}, start: time.Now()}
		var limited atomic.Bool
		limited.Store(true)
		work := func(context.Context) error {
			if limited.Load() {
				return retry.After(errors.New("quota"), 20*time.Hour)
			}
			return nil
		}
		var wg sync.WaitGroup
		for _, name := range []string{"a", "b"} {
			wg.Go(func() { _ = r.run(ctx, name, 5*time.Minute, work) })
		}
		time.Sleep(time.Hour)
		before := len(r.done())
		limited.Store(false)
		wg.Go(func() { _ = r.run(ctxC, "c", 5*time.Minute, work) })
		time.Sleep(6 * time.Minute)
		stopC()
		started := len(r.done())
		if started == before {
			t.Fatal("the replica that starts did not take a turn")
		}
		time.Sleep(time.Hour)
		stop()
		wg.Wait()
		if got := len(r.done()) - started; got < 10 {
			t.Errorf("%d turns in the hour after, every 5 minutes: %v", got, r.done())
		}
	})
}

// brokenLeaser is a Leaser whose database does not answer while down.
type brokenLeaser struct {
	Leaser
	down atomic.Bool
}

func (b *brokenLeaser) Acquire(ctx context.Context, key, owner string, ttl time.Duration) (bool, error) {
	if b.down.Load() {
		return false, errors.New("the database system is starting up")
	}
	return b.Leaser.Acquire(ctx, key, owner, ttl)
}

// A turn lost because the database did not answer is not put off by a whole interval.
func TestATurnWithoutADatabaseComesBackSoon(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		l := &brokenLeaser{Leaser: &Memory{}}
		r := &replicas{l: l, start: time.Now()}
		l.down.Store(true)
		var wg sync.WaitGroup
		wg.Go(func() { _ = r.run(ctx, "a", time.Hour, func(context.Context) error { return nil }) })
		time.Sleep(time.Minute)
		l.down.Store(false)
		time.Sleep(10 * time.Minute)
		stop()
		wg.Wait()
		if got := r.done(); len(got) != 1 || got[0].at > 8*time.Minute {
			t.Errorf("turns %v, want one a few minutes after the database is back", got)
		}
	})
}

func TestEveryStopsOnAPermanentError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := &replicas{l: &Memory{}, start: time.Now()}
		refused := errors.New("wrong password")
		if err := r.run(t.Context(), "a", time.Minute, func(context.Context) error { return retry.Permanent(refused) }); !errors.Is(err, refused) {
			t.Errorf("got %v", err)
		}
		if got := r.done(); len(got) != 1 {
			t.Errorf("turns %v", got)
		}
	})
}

// A source with more files than a poll takes is due again after a second: the replica that saw
// them has time to come back before another, which would only look at them.
func TestHeadStart(t *testing.T) {
	for wait, want := range map[time.Duration]time.Duration{
		time.Second: 5 * time.Second, 20 * time.Second: 10 * time.Second,
		time.Minute: 30 * time.Second, 12 * time.Hour: 30 * time.Second,
	} {
		if got := headStart(wait); got != want {
			t.Errorf("headStart(%v) = %v, want %v", wait, got, want)
		}
	}
}

// A clock set back does not leave every source waiting for it.
func TestAClockSetBackMakesTheWorkDue(t *testing.T) {
	c := &clock{now: time.Unix(10_000, 0)}
	m := &Memory{Now: c.Now}
	rest := func(_ context.Context, h *Held) error { h.Rest(time.Minute); return nil }
	if err := Hold(t.Context(), m, "k", "a", time.Minute, rest); err != nil {
		t.Fatal(err)
	}
	if err := Hold(t.Context(), m, "k", "b", time.Minute, rest); !errors.Is(err, ErrHeld) {
		t.Fatalf("got %v, want ErrHeld", err)
	}
	c.Add(-time.Hour)
	if err := Hold(t.Context(), m, "k", "b", time.Minute, rest); err != nil {
		t.Fatalf("an hour back: %v", err)
	}
}
