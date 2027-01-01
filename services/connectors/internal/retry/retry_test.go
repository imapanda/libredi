package retry

import (
	"context"
	"errors"
	"fmt"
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

// Under Once an operation is tried once, and its failure is the one it gave.
func TestOnceTriesOnce(t *testing.T) {
	refused := errors.New("refused")
	calls := 0
	n, err := Do(Once(t.Context()), Default, func(context.Context, int) error { calls++; return refused })
	if n != 1 || calls != 1 || !errors.Is(err, refused) || IsPermanent(err) {
		t.Errorf("%d attempts, %d calls, %v", n, calls, err)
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

func TestAfterIsAWaitTheSourceAskedFor(t *testing.T) {
	err := After(errors.New("intake answered 429"), 90*time.Second)
	if d, ok := AfterOf(fmt.Errorf("deliver a.edi: %w", err)); !ok || d != 90*time.Second {
		t.Fatalf("AfterOf = %v, %v", d, ok)
	}
	if Wait(err, time.Minute) != 90*time.Second || Wait(err, 2*time.Minute) != 2*time.Minute ||
		Wait(errors.New("other"), time.Minute) != time.Minute || Wait(nil, time.Minute) != time.Minute {
		t.Fatal("Wait is not the longer of the interval and the wait asked for")
	}
	if After(nil, time.Second) != nil {
		t.Fatal("After(nil) is not nil")
	}
}

var errRefused = errors.New("intake answered 413")

func TestNotPermanentKeepsTheCauseAndDropsTheMark(t *testing.T) {
	err := fmt.Errorf("deliver a.edi: %w", Permanent(errRefused))
	got := NotPermanent(err)
	if IsPermanent(got) || !errors.Is(got, errRefused) || got.Error() != err.Error() {
		t.Fatalf("NotPermanent = %v (permanent %v, is %v)", got, IsPermanent(got), errors.Is(got, errRefused))
	}
	other := errors.New("transient")
	if NotPermanent(other) != other {
		t.Fatal("an error without the mark is not returned as it is")
	}
}

// Unmarking keeps every error err holds, and the wait it asked for; a mark beside it still counts.
func TestNotPermanentKeepsEveryErrorItHolds(t *testing.T) {
	sibling := errors.New("move to the error folder failed")
	err := errors.Join(fmt.Errorf("deliver a.edi: %w", Permanent(errRefused)), After(sibling, time.Minute))
	got := NotPermanent(err)
	if IsPermanent(got) || !errors.Is(got, errRefused) || !errors.Is(got, sibling) || got.Error() != err.Error() {
		t.Fatalf("NotPermanent = %v (permanent %v)", got, IsPermanent(got))
	}
	if d, ok := AfterOf(got); !ok || d != time.Minute {
		t.Fatalf("the wait is lost: %v, %v", d, ok)
	}
	if !IsPermanent(errors.Join(got, Permanent(errors.New("login refused")))) {
		t.Fatal("a permanent error beside an unmarked one is not reported")
	}
}
