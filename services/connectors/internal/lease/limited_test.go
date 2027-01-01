package lease

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// Five hundred endpoints due at once are polled a few at a time, each in its turn; a server that
// does not answer holds one place for as long as its poll may take, and the others go on.
func TestAReplicaPollsAFewEndpointsAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const endpoints, places = 500, 8
		start := time.Now()
		leases := Limit(&Memory{}, places)
		var mu sync.Mutex
		running, most := 0, 0
		first := map[int]time.Duration{}
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		for e := range endpoints {
			key := fmt.Sprint("endpoint-", e)
			wg.Go(func() {
				_ = Every(ctx, leases, key, "r1", 5*time.Minute, func(ctx context.Context) (time.Duration, error) {
					return 5 * time.Minute, Hold(ctx, leases, key, "r1", time.Minute, func(ctx context.Context, h *Held) error {
						mu.Lock()
						running++
						most = max(most, running)
						if _, again := first[e]; !again {
							first[e] = time.Since(start)
						}
						mu.Unlock()
						work := time.Second
						if e < 3 {
							work = 10 * time.Minute // three servers that do not answer
						}
						select {
						case <-time.After(work):
						case <-ctx.Done():
						}
						mu.Lock()
						running--
						mu.Unlock()
						h.Rest(5 * time.Minute)
						return ctx.Err()
					})
				})
			})
		}
		time.Sleep(5 * time.Minute)
		mu.Lock()
		if most != places {
			t.Errorf("%d polls at once, want %d", most, places)
		}
		// 497 polls of a second over the 5 places the three servers leave: 100 seconds.
		if len(first) != endpoints {
			t.Errorf("%d of %d endpoints polled", len(first), endpoints)
		}
		for e, at := range first {
			if at > 110*time.Second {
				t.Errorf("endpoint %d polled first after %v", e, at)
			}
		}
		mu.Unlock()
		stop()
		wg.Wait()
	})
}

func TestAPlaceIsGivenBackWhateverBecomesOfTheLease(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := &Memory{}
		l := Limit(m, 1)
		if ok, _ := m.Acquire(t.Context(), "busy", "other/1", time.Hour); !ok {
			t.Fatal("not acquired")
		}
		for range 3 {
			if err := Hold(t.Context(), l, "busy", "a", time.Minute, func(context.Context, *Held) error { return nil }); !errors.Is(err, ErrHeld) {
				t.Fatalf("got %v, want ErrHeld", err)
			}
		}
		refused := errors.New("refused")
		if err := Hold(t.Context(), l, "k", "a", time.Minute, func(context.Context, *Held) error { return refused }); !errors.Is(err, refused) {
			t.Fatal(err)
		}
		if err := Hold(t.Context(), l, "k", "a", time.Minute, func(ctx context.Context, _ *Held) error {
			// The only place is taken: the next one waits for it, for as long as its caller does.
			short, cancel := context.WithTimeout(ctx, time.Second)
			defer cancel()
			if ok, err := l.Acquire(short, "k2", "a/2", time.Minute); ok || !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("a second lease: %v, %v", ok, err)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if ok, err := l.Acquire(t.Context(), "k2", "a/3", time.Minute); !ok || err != nil {
			t.Fatalf("the place was not given back: %v, %v", ok, err)
		}
	})
}

// An endpoint another replica polled is known not to be due without a place, which may be long to
// come.
func TestAnEndpointThatIsNotDueWaitsForNoPlace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := &Memory{}
		if err := Hold(t.Context(), m, "k", "other", time.Minute, func(_ context.Context, h *Held) error { h.Rest(time.Hour); return nil }); err != nil {
			t.Fatal(err)
		}
		l := Limit(m, 1)
		if ok, err := l.Acquire(t.Context(), "slow", "a/1", time.Hour); !ok || err != nil {
			t.Fatalf("%v, %v", ok, err)
		}
		start := time.Now()
		if ok, err := l.Acquire(t.Context(), "k", "a/2", time.Minute); ok || err != nil {
			t.Fatalf("not due: %v, %v", ok, err)
		}
		if waited := time.Since(start); waited != 0 {
			t.Errorf("waited %v for a place", waited)
		}
	})
}
