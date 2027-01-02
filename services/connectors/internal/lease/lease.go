// Package lease lets several replicas of the connectors service agree that only one of them
// works on a given key (for example one remote endpoint) at a time.
//
// A lease has an owner and a time to live. The holder renews it while it works; if the
// holder dies, the lease expires and another replica takes over. Postgres is shared by all the
// replicas of a database; Memory is the in-process implementation, for one replica and tests.
//
// Work done again and again (a poll) also rests between two turns, for every replica: the holder
// says for how long (Held.Rest), and nobody acquires the lease before. So an endpoint polled
// every five minutes is polled every five minutes, whatever the number of replicas.
package lease

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	mathrand "math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// ErrHeld means another owner holds the lease, or the work under it is not due yet.
var ErrHeld = errors.New("lease: held by another owner, or not due")

// ErrLost means the lease expired or was taken while its holder was working.
var ErrLost = errors.New("lease: lost")

// errAcquire is a lease nobody could say anything of, as its database does not answer.
var errAcquire = errors.New("lease: acquire")

// errNotRested is work done whose next turn could not be recorded for the other replicas.
var errNotRested = errors.New("when it is due next")

// Leaser grants leases. Every method is safe for concurrent use across replicas.
type Leaser interface {
	// Acquire takes the lease for key if it is free or expired. It reports false when
	// another owner holds it, or when the work under it still rests (Rest). Acquiring a lease
	// one already holds renews it.
	Acquire(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	// Renew extends a lease the owner holds. It reports false when the owner lost it.
	Renew(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	// Release frees the lease if the owner still holds it.
	Release(ctx context.Context, key, owner string) error
	// Rest keeps every replica from acquiring the lease for wait, once its holder released it.
	// The holder's own replica may acquire it then; the others a moment later (headStart), so
	// that the work stays with a replica while it lives: a poller remembers the files of its
	// last listing. It does nothing when the owner no longer holds the lease.
	Rest(ctx context.Context, key, owner string, wait time.Duration) error
	// DueIn is how long the work under key still rests for a replica: zero or less when it may
	// acquire the lease, if nobody holds it.
	DueIn(ctx context.Context, key, replica string) (time.Duration, error)
	// Hasten makes the work under key due in most from now at the latest: a replica started with
	// a shorter interval than the last turn's does not wait for the longer one.
	Hasten(ctx context.Context, key string, most time.Duration) error
}

// headStart is how long the replica that did the work last has it for itself once it is due,
// before any other may take it: what a takeover adds to the wait when a replica is gone.
// Five seconds at least, as a short wait is that of a source with more files than a poll takes: a
// replica that never saw them would only look at them.
func headStart(wait time.Duration) time.Duration {
	return min(max(wait/2, 5*time.Second), 30*time.Second)
}

// replicaOf is the replica of a token of Hold: the owner, without the nonce of the call.
func replicaOf(token string) string {
	if i := strings.LastIndexByte(token, '/'); i >= 0 {
		return token[:i]
	}
	return token
}

// Held is a lease that Hold holds on behalf of the work it runs.
type Held struct {
	l     Leaser
	key   string
	token string
	ttl   time.Duration
	rest  time.Duration
}

// Rest makes the work under the lease rest for wait once this hold ends, for every replica:
// Hold records it before it releases the lease, unless its context is done (the replica stops)
// or the lease was lost. Call it from the function Hold runs.
func (h *Held) Rest(wait time.Duration) { h.rest = wait }

// Confirm renews the lease now and returns an error wrapping ErrLost if it is no longer
// held. Call it right before an irreversible step, such as deleting a remote file.
func (h *Held) Confirm(ctx context.Context) error {
	renewCtx, cancel := context.WithTimeout(ctx, h.ttl/3)
	defer cancel()
	ok, err := h.l.Renew(renewCtx, h.key, h.token, h.ttl)
	if err != nil || !ok {
		return fmt.Errorf("lease %s: %w", h.key, errors.Join(ErrLost, err))
	}
	return nil
}

// Hold acquires the lease for key, runs fn while renewing the lease every ttl/3, then
// releases it. It returns ErrHeld without running fn when another holder has the lease.
//
// Each call holds the lease under its own token, owner plus a random nonce, so two calls
// in one replica never mistake each other's lease for theirs. Every renewal is bounded by
// ttl/3. fn's context is cancelled with ErrLost as its cause when a renewal reports the
// lease lost, or when no renewal has succeeded for 2/3 of the TTL (the lease may expire
// before the next try); Hold then returns an error wrapping ErrLost.
func Hold(ctx context.Context, l Leaser, key, owner string, ttl time.Duration, fn func(ctx context.Context, h *Held) error) error {
	if ttl <= 0 {
		return errors.New("lease: ttl must be positive")
	}
	if owner == "" || l == nil {
		return errors.New("lease: a leaser and an owner are required")
	}
	nonce := make([]byte, 8)
	_, _ = rand.Read(nonce)
	h := &Held{l: l, key: key, token: owner + "/" + hex.EncodeToString(nonce), ttl: ttl}
	ok, err := l.Acquire(ctx, key, h.token, ttl)
	if err != nil {
		return fmt.Errorf("%w %s: %w", errAcquire, key, err)
	}
	if !ok {
		return ErrHeld
	}
	defer func() {
		// Release even when ctx is cancelled, so another replica does not wait for the TTL.
		releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_ = l.Release(releaseCtx, key, h.token)
	}()

	workCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	renewals, done := context.WithCancel(workCtx)
	defer done()
	renewed := make(chan struct{})
	go func() {
		defer close(renewed)
		ticker := time.NewTicker(ttl / 3)
		defer ticker.Stop()
		lastOK := time.Now()
		for {
			select {
			case <-renewals.Done():
				return
			case <-ticker.C:
				renewCtx, cancelRenew := context.WithTimeout(renewals, ttl/3)
				ok, err := l.Renew(renewCtx, key, h.token, ttl)
				cancelRenew()
				switch {
				case renewals.Err() != nil:
					return // the work is over: what an interrupted renewal says counts no more
				case err == nil && ok:
					lastOK = time.Now()
				case err == nil || time.Since(lastOK) >= ttl*2/3:
					cancel(errors.Join(ErrLost, err))
					return
				}
			}
		}
	}()
	// A bug met under the lease ends this work alone, and its error says so.
	err = obs.Caught(func() error { return fn(workCtx, h) })
	done() // without waiting for a renewal that waits for the database
	<-renewed
	if cause := context.Cause(workCtx); errors.Is(cause, ErrLost) {
		return fmt.Errorf("lease %s: %w", key, errors.Join(cause, err))
	}
	// A replica that stops in the middle of the work (ctx is done) leaves it due: another takes it.
	if h.rest > 0 && ctx.Err() == nil {
		restCtx, cancelRest := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancelRest()
		if restErr := l.Rest(restCtx, key, h.token, h.rest); restErr != nil {
			return errors.Join(err, fmt.Errorf("lease %s: %w: %w", key, errNotRested, restErr))
		}
	}
	return err
}

// heldRetry is how often, at most, a replica looks again at a lease another one holds.
const heldRetry = 30 * time.Second

// Every runs turn again and again until ctx is done, or until it returns a permanent error
// (retry.Permanent), which Every returns. turn takes the lease of key with Hold, makes the work rest
// for the wait it returns (Held.Rest), at least interval as a rule, and returns Hold's error: with
// ErrHeld, the turn was another replica's. All the replicas that run Every with one key share its
// turns: one replica does the work, then nobody until the wait is over. A replica that does not
// come for its next turn is replaced headStart later, and at once after that wait when it died in
// the middle of the work. No replica sleeps longer than interval without looking again: another one
// may have shortened the wait (Hasten) and be gone since.
func Every(ctx context.Context, l Leaser, key, replica string, interval time.Duration,
	turn func(ctx context.Context) (wait time.Duration, err error)) error {
	hastened := false
	for {
		if !hastened { // at the first turn with a database that answers
			hastened = l.Hasten(ctx, key, interval) == nil
		}
		wait, err := turn(ctx)
		if retry.IsPermanent(err) && ctx.Err() == nil {
			return err
		}
		if !pause(ctx, l, key, replica, interval, wait, err) {
			return nil
		}
	}
}

// pause waits for the next turn of the work under key: wait after a turn of this replica, or else
// (ErrHeld) the time the other replicas left; interval at most. It reports false when ctx is done.
func pause(ctx context.Context, l Leaser, key, replica string, interval, wait time.Duration, err error) bool {
	switch {
	case errors.Is(err, ErrHeld):
		due, dueErr := l.DueIn(ctx, key, replica)
		if dueErr != nil || due <= 0 {
			// Held now, by a replica that works or by one that just died, whose lease ends with it;
			// or due this very moment.
			due = min(wait/10, heldRetry)
		}
		wait = due
	case errors.Is(err, errAcquire):
		// The database did not answer, and the work is not done: it does not wait a whole interval. At
		// random a little, as every endpoint of the replica found the same.
		again := max(wait/10, heldRetry)
		wait = min(wait, again+mathrand.N(again/5))
	}
	if interval > 0 && !errors.Is(err, errNotRested) {
		wait = min(wait, interval) // the turn is refused (ErrHeld) when it is not due yet
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// Memory is a Leaser for one process: replicas in different processes do not see it.
type Memory struct {
	// Now returns the current time; nil means time.Now. Tests set it to move time.
	Now func() time.Time

	mu     sync.Mutex
	leases map[string]entry
	rests  map[string]rest
}

type entry struct {
	owner   string
	expires time.Time
}

// rest is when the work under a key is due again: for the replica that did it last, and for all.
type rest struct {
	replica         string
	ran, next, open time.Time
}

// dueIn is how long it still is at now; nothing when the clock was set back since the last turn.
func (r rest) dueIn(now time.Time, replica string) time.Duration {
	switch {
	case now.Before(r.ran):
		return 0
	case r.replica == replica:
		return r.next.Sub(now)
	}
	return r.open.Sub(now)
}

func (m *Memory) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

// Acquire implements Leaser.
func (m *Memory) Acquire(_ context.Context, key, owner string, ttl time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	e, held := m.leases[key]
	held = held && now.Before(e.expires)
	if held && e.owner != owner {
		return false, nil
	}
	if r, ok := m.rests[key]; ok && !held && r.dueIn(now, replicaOf(owner)) > 0 {
		return false, nil
	}
	if m.leases == nil {
		m.leases = make(map[string]entry)
	}
	m.leases[key] = entry{owner: owner, expires: now.Add(ttl)}
	return true, nil
}

// Renew implements Leaser.
func (m *Memory) Renew(_ context.Context, key, owner string, ttl time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	e, ok := m.leases[key]
	if !ok || e.owner != owner || !now.Before(e.expires) {
		return false, nil
	}
	m.leases[key] = entry{owner: owner, expires: now.Add(ttl)}
	return true, nil
}

// Release implements Leaser.
func (m *Memory) Release(_ context.Context, key, owner string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e, ok := m.leases[key]; ok && e.owner == owner {
		delete(m.leases, key)
	}
	return nil
}

// Rest implements Leaser.
func (m *Memory) Rest(_ context.Context, key, owner string, wait time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e, ok := m.leases[key]; !ok || e.owner != owner {
		return nil
	}
	if m.rests == nil {
		m.rests = make(map[string]rest)
	}
	now := m.now()
	m.rests[key] = rest{replica: replicaOf(owner), ran: now, next: now.Add(wait), open: now.Add(wait + headStart(wait))}
	return nil
}

// DueIn implements Leaser.
func (m *Memory) DueIn(_ context.Context, key, replica string) (time.Duration, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.rests[key]
	if !ok {
		return 0, nil
	}
	return r.dueIn(m.now(), replica), nil
}

// Hasten implements Leaser.
func (m *Memory) Hasten(_ context.Context, key string, most time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	latest := m.now().Add(most)
	if r, ok := m.rests[key]; ok && r.next.After(latest) {
		r.next, r.open = latest, latest.Add(headStart(most))
		m.rests[key] = r
	}
	return nil
}
