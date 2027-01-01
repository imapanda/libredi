// Package retry runs an operation again after transient failures, with exponential backoff
// and full jitter, and stops at once when the context is cancelled.
package retry

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Policy says how many times to try and how long to wait between tries.
type Policy struct {
	MaxAttempts int           // total tries, at least 1
	Initial     time.Duration // upper bound of the first wait
	Max         time.Duration // upper bound of any wait
}

// Default suits network transfers: 5 tries over about half a minute at most.
var Default = Policy{MaxAttempts: 5, Initial: 500 * time.Millisecond, Max: 15 * time.Second}

// Validate rejects a policy that would never try or never wait.
func (p Policy) Validate() error {
	if p.MaxAttempts < 1 {
		return errors.New("retry: MaxAttempts must be at least 1")
	}
	if p.Initial <= 0 || p.Max < p.Initial {
		return errors.New("retry: need 0 < Initial <= Max")
	}
	return nil
}

type permanent struct{ err error }

func (p permanent) Error() string { return p.err.Error() }
func (p permanent) Unwrap() error { return p.err }

// Permanent marks err as not worth retrying: Do returns it at once.
func Permanent(err error) error {
	if err == nil {
		return nil
	}
	return permanent{err}
}

// IsPermanent reports whether err, or an error it wraps, was marked with Permanent, and not
// unmarked since by NotPermanent.
func IsPermanent(err error) bool {
	switch e := err.(type) {
	case nil, unmarked:
		return false
	case permanent:
		return true
	case interface{ Unwrap() error }:
		return IsPermanent(e.Unwrap())
	case interface{ Unwrap() []error }:
		return slices.ContainsFunc(e.Unwrap(), IsPermanent)
	}
	return false
}

type onceKey struct{}

// Once returns a context under which Do calls its operation once, whatever its policy: for the one
// try that tells whether a server that was down answers again, while others wait for what it says.
func Once(ctx context.Context) context.Context { return context.WithValue(ctx, onceKey{}, true) }

// Do calls op until it succeeds, returns a permanent error, the attempts run out or ctx is
// done. op receives the attempt number, from 1. Do returns the number of attempts made.
// The wait before attempt n+1 is drawn uniformly in [0, min(Max, Initial*2^(n-1))].
// A longer one that the error asks for (After) is kept, and ends Do when it is over Max.
func Do(ctx context.Context, p Policy, op func(ctx context.Context, attempt int) error) (int, error) {
	if err := p.Validate(); err != nil {
		return 0, err
	}
	if ctx.Value(onceKey{}) != nil {
		p.MaxAttempts = 1
	}
	var err error
	for attempt := 1; ; attempt++ {
		if err = ctx.Err(); err != nil {
			return attempt - 1, err
		}
		if err = op(ctx, attempt); err == nil || IsPermanent(err) {
			return attempt, err
		}
		if attempt >= p.MaxAttempts {
			return attempt, fmt.Errorf("after %d attempts: %w", attempt, err)
		}
		wait := Backoff(p, attempt)
		if asked, ok := AfterOf(err); ok {
			if asked > p.Max {
				return attempt, err // for who can wait that long
			}
			wait = max(wait, asked)
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return attempt, errors.Join(ctx.Err(), err)
		case <-timer.C:
		}
	}
}

// Backoff returns the jittered wait after the given failed attempt.
func Backoff(p Policy, attempt int) time.Duration {
	ceiling := p.Initial
	for i := 1; i < attempt && ceiling < p.Max; i++ {
		ceiling *= 2
	}
	ceiling = min(ceiling, p.Max)
	return rand.N(ceiling + 1)
}

// laterError is an error whose source asked to be tried again after a while: an api that
// answered 429 with Retry-After, a daily quota reached.
type laterError struct {
	err   error
	after time.Duration
}

func (l laterError) Error() string { return l.err.Error() }
func (l laterError) Unwrap() error { return l.err }

// After marks err as one whose source asked to wait d before anything is tried again.
func After(err error, d time.Duration) error {
	if err == nil {
		return nil
	}
	return laterError{err, max(d, 0)}
}

// Later marks err as a failure of what is behind a source rather than of the file at hand (the
// intake or the archive unavailable): the pass stops there, and the next one tries again at its
// interval. It is After with no wait, and does not count against the file.
func Later(err error) error { return After(err, 0) }

// AfterOf returns the wait err asked for, and whether it asked for one.
func AfterOf(err error) (time.Duration, bool) {
	var l laterError
	if errors.As(err, &l) {
		return l.after, true
	}
	return 0, false
}

// MaxAfter bounds the wait a server asks for: a day, as the daily quotas of our api end at midnight.
const MaxAfter = 24 * time.Hour

// AfterHeader reads a Retry-After header: seconds, or an HTTP date. Zero when absent or not one.
func AfterHeader(v string, now time.Time) time.Duration {
	if v == "" {
		return 0
	}
	s, err := strconv.ParseInt(v, 10, 64)
	switch {
	case err == nil && s <= 0:
		return 0
	case err == nil:
		return min(time.Duration(min(s, int64(MaxAfter/time.Second)))*time.Second, MaxAfter)
	case errors.Is(err, strconv.ErrRange):
		if strings.HasPrefix(v, "-") {
			return 0
		}
		return MaxAfter // more seconds than an int64 holds: the longest wait
	}
	if at, err := http.ParseTime(v); err == nil && at.After(now) {
		return min(at.Sub(now), MaxAfter)
	}
	return 0
}

// Wait is how long to wait before the next poll of a source: its interval, or longer when the
// last poll was told to wait.
func Wait(err error, interval time.Duration) time.Duration {
	if d, ok := AfterOf(err); ok && d > interval {
		return d
	}
	return interval
}

// NotPermanent returns err without its permanent mark, for an error of one file or message that
// must not stop its source: Run stops on a permanent error of the source itself (a refused
// login), never on one of its files. errors.Is and errors.As still find every error err holds,
// and AfterOf its wait; IsPermanent no longer reports it.
func NotPermanent(err error) error {
	if !IsPermanent(err) {
		return err
	}
	return unmarked{err}
}

type unmarked struct{ err error }

func (u unmarked) Error() string { return u.err.Error() }
func (u unmarked) Unwrap() error { return u.err }
