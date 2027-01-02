// Package guard keeps a bug met while the service does one thing (a poll, a file, a delivery) from
// stopping all the others: in Go, a panic nobody recovers ends the process, and a partner's server
// whose answer leads to one would do so again at each poll (docs/failure-modes.md).
//
// Only the work of one thing goes through it, with what that thing holds: its session, its lease.
// What the services share is not protected, and a panic there still ends the process.
package guard

import (
	"fmt"
	"path"
	"runtime"
	"runtime/debug"
	"strings"
)

// Panic is the bug, as the error of the work it ended. It does not unwrap the error that was given to
// panic, if it was one: a bug is never what that error means to those who look for it (a refusal for
// good, an outage, a wait).
type Panic struct {
	// Value is what was given to panic: its text may quote what a partner sent.
	Value any
	stack []byte
	at    string
}

// Error implements error.
func (p *Panic) Error() string { return fmt.Sprintf("panic: %v", p.Value) }

// Code implements obs.Coder.
func (p *Panic) Code() string { return "PANIC" }

// At is the function and the line that panicked, for the logs.
func (p *Panic) At() string { return p.at }

// Stack is the stack of the goroutine as it panicked.
func (p *Panic) Stack() string { return string(p.stack) }

// Run runs f, and gives its panic back as a *Panic.
func Run(f func() error) (err error) {
	defer func() {
		if v := recover(); v != nil {
			err = &Panic{Value: v, stack: debug.Stack(), at: where()}
		}
	}()
	return f()
}

// where is the frame that panicked: the first one below those of the runtime's panic.
func where() string {
	pcs := make([]uintptr, 64)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(3, pcs)]) // where, and the deferred function
	for {
		f, more := frames.Next()
		if f.Function != "" && !strings.HasPrefix(f.Function, "runtime.") {
			return fmt.Sprintf("%s (%s:%d)", path.Base(f.Function), path.Base(f.File), f.Line)
		}
		if !more {
			return "unknown"
		}
	}
}
