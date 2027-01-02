package guard

import (
	"errors"
	"io"
	"runtime"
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
	var bug runtime.Error
	if !errors.As(err, &bug) {
		t.Errorf("the error given to panic is lost: %v", err)
	}
	if err := Run(func() error { panic("a text") }); err == nil || err.Error() != "panic: a text" || errors.Unwrap(err) != nil {
		t.Errorf("%v", err)
	}
}
