package obs

import (
	"fmt"
	"runtime/debug"
)

// PanicError is a panic turned into the failure of the work it happened in: of one endpoint, or of
// one job, rather than of the service and of every other endpoint.
type PanicError struct {
	Value any
	Stack []byte
}

// Error holds the value and the stack: for debug lines only, as every text of an error.
func (e *PanicError) Error() string { return fmt.Sprintf("panic: %v\n%s", e.Value, e.Stack) }

// Code is the errorCode of the logs (Coder).
func (e *PanicError) Code() string { return "PANIC" }

// Recovered, deferred, makes a panic of the function the error it returns.
//
//	func poll() (err error) {
//		defer obs.Recovered(&err)
func Recovered(err *error) {
	if v := recover(); v != nil {
		*err = &PanicError{Value: v, Stack: debug.Stack()}
	}
}
