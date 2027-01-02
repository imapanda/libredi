package circuit

import (
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// clock is the time of a test.
type clock struct{ now time.Time }

func (c *clock) pass(d time.Duration) { c.now = c.now.Add(d) }

func newCircuit(changes *[]time.Duration) (*Circuit, *clock) {
	at := &clock{now: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
	return New(Options{Dependency: "api", Failures: 3, OpenFor: time.Second, MaxOpen: 3 * time.Second,
		Changed: func(d time.Duration) { *changes = append(*changes, d) }, Now: func() time.Time { return at.now }}), at
}

// call makes a call that ends with v, and reports whether it was let through.
func call(t *testing.T, c *Circuit, v Verdict) bool {
	t.Helper()
	end, err := c.Begin()
	var refused *OpenError
	if errors.As(err, &refused) {
		if refused.After <= 0 || refused.Code() != "CIRCUIT_OPEN" {
			t.Errorf("refused with %+v", refused)
		}
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	end(v)
	end(Failure) // told twice, it counts once
	return true
}

func TestOpensAfterFailuresInARowAndNoOther(t *testing.T) {
	var changes []time.Duration
	c, _ := newCircuit(&changes)
	for _, v := range []Verdict{Failure, Failure, Answer, Failure, Unknown, Failure} {
		if !call(t, c, v) {
			t.Fatal("refused before three failures in a row")
		}
	}
	if c.Refusing() || len(changes) != 0 {
		t.Fatalf("open after two failures in a row: %v", changes)
	}
	call(t, c, Failure)
	if call(t, c, Answer) || !c.Refusing() || !slices.Equal(changes, []time.Duration{time.Second}) {
		t.Fatalf("not open after three failures in a row: %v", changes)
	}
}

func TestTriesOneCallThenLongerAndLonger(t *testing.T) {
	var changes []time.Duration
	c, at := newCircuit(&changes)
	for range 3 {
		call(t, c, Failure)
	}
	for _, wait := range []time.Duration{time.Second, 2 * time.Second, 3 * time.Second, 3 * time.Second} {
		at.pass(wait - time.Millisecond)
		if call(t, c, Answer) {
			t.Fatalf("let through before %v", wait)
		}
		at.pass(time.Millisecond)
		end, err := c.Begin()
		if err != nil {
			t.Fatalf("after %v: %v", wait, err)
		}
		if call(t, c, Answer) {
			t.Fatal("a second call while one tries")
		}
		end(Failure)
	}
	if want := []time.Duration{1e9, 2e9, 3e9, 3e9, 3e9}; !slices.Equal(changes, want) {
		t.Errorf("opened for %v, want %v", changes, want)
	}
	at.pass(3 * time.Second)
	if !call(t, c, Answer) || c.Refusing() || changes[len(changes)-1] != 0 {
		t.Fatalf("not closed by an answer: %v", changes)
	}
	// From the start again.
	for range 3 {
		call(t, c, Failure)
	}
	if changes[len(changes)-1] != time.Second {
		t.Errorf("opened for %v after it had closed", changes[len(changes)-1])
	}
}

func TestOnlyOneOfManyTriesADependencyThatFailed(t *testing.T) {
	var changes []time.Duration
	c, at := newCircuit(&changes)
	for range 3 {
		call(t, c, Failure)
	}
	at.pass(time.Second)
	var passed atomic.Int32
	var all sync.WaitGroup
	for range 50 {
		all.Go(func() {
			if _, err := c.Begin(); err == nil {
				passed.Add(1) // and has not ended
			}
			c.Refusing()
		})
	}
	all.Wait()
	if passed.Load() != 1 {
		t.Errorf("%d calls let through at once, want one", passed.Load())
	}
}

func TestACallThatTellsNothingLeavesTheTryToTheNext(t *testing.T) {
	var changes []time.Duration
	c, at := newCircuit(&changes)
	for range 3 {
		call(t, c, Failure)
	}
	at.pass(time.Second)
	if !call(t, c, Unknown) || !c.Refusing() {
		t.Fatal("closed by a call that told nothing")
	}
	if !call(t, c, Answer) || c.Refusing() {
		t.Fatal("the next call was not let through")
	}
}

func TestACallBegunBeforeDecidesNothing(t *testing.T) {
	var changes []time.Duration
	c, at := newCircuit(&changes)
	early, err := c.Begin()
	if err != nil {
		t.Fatal(err)
	}
	late, err := c.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		call(t, c, Failure)
	}
	early(Answer)
	if !c.Refusing() {
		t.Error("closed by a call begun before it opened")
	}
	at.pass(time.Second)
	call(t, c, Answer)
	late(Failure)
	if c.Refusing() || len(changes) != 2 {
		t.Errorf("a call begun before it closed counted: %v", changes)
	}
}

func TestACircuitNothingAsksIsForgotten(t *testing.T) {
	var changes []time.Duration
	c, at := newCircuit(&changes)
	for range 3 {
		call(t, c, Failure)
	}
	at.pass(ForgottenAfter)
	if !c.Refusing() {
		t.Error("forgotten too soon")
	}
	at.pass(time.Millisecond)
	if c.Refusing() {
		t.Error("told as open for ever")
	}
}
