package retry

import (
	"context"
	"errors"
	"testing"
	"time"
)

var fast = Policy{MaxAttempts: 4, Initial: time.Millisecond, Max: 2 * time.Millisecond}

func TestDoRetriesUntilSuccess(t *testing.T) {
	n, err := Do(t.Context(), fast, func(_ context.Context, attempt int) error {
		if attempt < 3 {
			return errors.New("transient")
		}
		return nil
	})
	if err != nil || n != 3 {
		t.Fatalf("got %d, %v", n, err)
	}
}

func TestDoStopsOnPermanentErrorsAndAfterMaxAttempts(t *testing.T) {
	boom := errors.New("boom")
	if n, err := Do(t.Context(), fast, func(context.Context, int) error { return Permanent(boom) }); n != 1 || !errors.Is(err, boom) {
		t.Fatalf("permanent: got %d, %v", n, err)
	}
	if n, err := Do(t.Context(), fast, func(context.Context, int) error { return boom }); n != 4 || !errors.Is(err, boom) || IsPermanent(err) {
		t.Fatalf("exhausted: got %d, %v", n, err)
	}
}

func TestDoStopsWhenTheContextIsCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	slow := Policy{MaxAttempts: 10, Initial: time.Hour, Max: time.Hour}
	n, err := Do(ctx, slow, func(context.Context, int) error { cancel(); return errors.New("x") })
	if n != 1 || !errors.Is(err, context.Canceled) {
		t.Fatalf("got %d, %v", n, err)
	}
}

func TestBackoffStaysUnderTheCeiling(t *testing.T) {
	p := Policy{MaxAttempts: 10, Initial: 100 * time.Millisecond, Max: time.Second}
	for attempt, ceiling := range map[int]time.Duration{1: 100 * time.Millisecond, 3: 400 * time.Millisecond, 9: time.Second} {
		for range 50 {
			if d := Backoff(p, attempt); d < 0 || d > ceiling {
				t.Fatalf("attempt %d: wait %v above %v", attempt, d, ceiling)
			}
		}
	}
	if (Policy{}).Validate() == nil {
		t.Fatal("zero policy accepted")
	}
}
