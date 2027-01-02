package guard

import (
	"errors"
	"io"
	"strings"
	"testing"
)

func TestRunGivesTheErrorOfTheWork(t *testing.T) {
	if err := Run(func() error { return nil }); err != nil {
		t.Errorf("%v", err)
	}
	if err := Run(func() error { return io.EOF }); err != io.EOF {
		t.Errorf("%v, want the error itself", err)
	}
}

func outOfRange(files []string, i int) error {
	_ = files[i]
	return nil
}

func TestRunMakesAPanicTheErrorOfTheWork(t *testing.T) {
	var p *Panic
	err := Run(func() error { return outOfRange(nil, 3) })
	if !errors.As(err, &p) {
		t.Fatalf("%T %v", err, err)
	}
	if !strings.HasPrefix(p.At(), "guard.outOfRange (guard_test.go:") {
		t.Errorf("at %q", p.At())
	}
	if !strings.Contains(p.Stack(), "guard.outOfRange") || p.Code() != "PANIC" {
		t.Errorf("code %q, stack %s", p.Code(), p.Stack())
	}
	if err := Run(func() error { panic("a text") }); err == nil || err.Error() != "panic: a text" {
		t.Errorf("%v", err)
	}
	// A panic with an error is a bug all the same, not what the error means elsewhere.
	if err := Run(func() error { panic(io.EOF) }); !errors.As(err, &p) || p.Value != io.EOF || errors.Is(err, io.EOF) {
		t.Errorf("%v", err)
	}
}
