package obs

import (
	"errors"
	"io"
	"strings"
	"testing"
)

type files struct{ names []string }

func (f *files) outOfRange(i int) string { return f.names[i] }

func TestCaughtGivesTheErrorOfTheWork(t *testing.T) {
	if err := Caught(func() error { return nil }); err != nil {
		t.Errorf("%v", err)
	}
	if err := Caught(func() error { return io.EOF }); err != io.EOF {
		t.Errorf("%v, want the error itself", err)
	}
}

func TestCaughtMakesAPanicTheErrorOfTheWork(t *testing.T) {
	var bug *PanicError
	err := Caught(func() error { _ = (&files{}).outOfRange(3); return nil })
	if !errors.As(err, &bug) {
		t.Fatalf("%T %v", err, err)
	}
	// By the runtime, in a method; then by our own code.
	if at := bug.At(); !strings.HasPrefix(at, "obs.(*files).outOfRange (caught_test.go:") {
		t.Errorf("at %q in\n%s", at, bug.Stack)
	}
	err = Caught(func() error { panic("a text") })
	if !errors.As(err, &bug) || !strings.HasPrefix(bug.At(), "obs.TestCaughtMakesAPanicTheErrorOfTheWork") {
		t.Errorf("at %q in\n%s", bug.At(), bug.Stack)
	}
	// A panic with an error is a bug all the same, not what the error means elsewhere (a refusal for
	// good, an outage, a wait).
	if err := Caught(func() error { panic(io.EOF) }); !errors.As(err, &bug) || bug.Value != io.EOF || errors.Is(err, io.EOF) {
		t.Errorf("%v", err)
	}
	if at := (&PanicError{}).At(); at != "unknown" {
		t.Errorf("at %q without a stack", at)
	}
}
