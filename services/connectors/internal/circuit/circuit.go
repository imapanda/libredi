// Package circuit leaves alone a dependency that keeps failing: after some failures in a row, the
// calls to it fail at once instead of each taking its whole time limit; now and then one call goes
// through, to see whether it is back. It is the Circuit of @libredi/service-kit, in Go
// (docs/failure-modes.md).
package circuit

import (
	"fmt"
	"sync"
	"time"
)

// Verdict is what the end of a call says of the dependency.
type Verdict int

const (
	// Answer: it works, whatever it answered to this call.
	Answer Verdict = iota
	// Failure: it is in trouble. What one file or one caller can cause is not one: it would stop
	// the calls of all the others.
	Failure
	// Unknown: nothing, the caller gave up for a reason of its own.
	Unknown
)

// OpenError means the call was not made: the dependency kept failing. After is the time until the
// next call may go through.
type OpenError struct {
	Dependency string
	After      time.Duration
}

func (e *OpenError) Error() string {
	return fmt.Sprintf("%s keeps failing: it is not called for another %s", e.Dependency, e.After.Round(time.Millisecond))
}

// Code is the errorCode of the logs (obs.Coder).
func (e *OpenError) Code() string { return "CIRCUIT_OPEN" }

// Defaults of Options.
const (
	DefaultFailures = 5
	DefaultOpenFor  = 5 * time.Second
	DefaultMaxOpen  = time.Minute
)

// ForgottenAfter is how long after the last call a circuit that is not closed is still told as
// open (Refusing): one that nothing asks any more cannot find that its dependency is back, and its
// alert must not last for ever.
const ForgottenAfter = 10 * time.Minute

// Options configures a Circuit; zero values mean the defaults.
type Options struct {
	Dependency string        // its name in the errors, the logs and the metrics, such as "api"
	Failures   int           // failures in a row that open the circuit
	OpenFor    time.Duration // how long it stays open the first time; twice as long after each failed try
	MaxOpen    time.Duration // longest it stays open
	// Changed, when set, is told when the circuit opens, and for how long, and when it closes
	// (zero). It runs with the circuit locked: it must not use the circuit.
	Changed func(openFor time.Duration)
	// Failed, when set, is told of each failure, in the same way.
	Failed func()
	Now    func() time.Time // nil means time.Now
}

type state int

const (
	closed state = iota
	open
	halfOpen
)

// Circuit is the circuit breaker of one dependency. It is safe for concurrent use.
type Circuit struct {
	o Options

	mu        sync.Mutex
	state     state
	inARow    int // failures in a row, while closed
	openings  int // times in a row that it opened without closing
	openUntil time.Time
	lastAsked time.Time
	// turn counts the changes of state: a call started before the last one decides nothing.
	turn int
}

// New returns a closed circuit.
func New(o Options) *Circuit {
	if o.Failures <= 0 {
		o.Failures = DefaultFailures
	}
	if o.OpenFor <= 0 {
		o.OpenFor = DefaultOpenFor
	}
	if o.MaxOpen <= 0 {
		o.MaxOpen = DefaultMaxOpen
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Circuit{o: o}
}

// Begin asks for a call: an *OpenError when it must not be made, else a function to call once,
// when the call has ended, with what it says of the dependency. The call must end by itself (a time
// limit of its own): while one tries a dependency that failed, the others are refused.
func (c *Circuit) Begin() (func(Verdict), error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.o.Now()
	c.lastAsked = now
	if c.state != closed {
		left := c.openUntil.Sub(now)
		switch {
		case c.state == halfOpen:
			return nil, &OpenError{Dependency: c.o.Dependency, After: c.o.OpenFor}
		case left > 0:
			return nil, &OpenError{Dependency: c.o.Dependency, After: left}
		}
		c.become(halfOpen)
	}
	turn := c.turn
	var once sync.Once
	return func(v Verdict) { once.Do(func() { c.end(turn, v) }) }, nil
}

func (c *Circuit) end(turn int, v Verdict) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if v == Failure && c.o.Failed != nil {
		c.o.Failed()
	}
	if turn != c.turn {
		return // begun before the circuit opened, or closed: it says nothing new
	}
	switch v {
	case Answer:
		c.inARow = 0
		if c.state == halfOpen {
			c.openings = 0
			c.become(closed)
			c.tell(0)
		}
	case Failure:
		c.inARow++
		if c.state == closed && c.inARow < c.o.Failures {
			return
		}
		wait := c.o.MaxOpen
		if c.openings < 16 {
			wait = min(wait, c.o.OpenFor<<c.openings)
		}
		c.openings++
		c.openUntil = c.o.Now().Add(wait)
		c.become(open)
		c.tell(wait)
	case Unknown:
		if c.state == halfOpen { // another call tries, as soon
			c.openUntil = c.o.Now()
			c.become(open)
		}
	}
}

func (c *Circuit) become(s state) {
	c.state = s
	c.turn++
	c.inARow = 0
}

func (c *Circuit) tell(openFor time.Duration) {
	if c.o.Changed != nil {
		c.o.Changed(openFor)
	}
}

// Refusing reports whether the circuit refuses calls, and was asked for one lately.
func (c *Circuit) Refusing() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state != closed && c.o.Now().Sub(c.lastAsked) <= ForgottenAfter
}
