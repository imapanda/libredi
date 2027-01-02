// Package lease lets several replicas of the connectors service agree that only one of them
// works on a given key (for example one remote endpoint) at a time.
//
// A lease has an owner and a time to live. The holder renews it while it works; if the
// holder dies, the lease expires and another replica takes over. Memory is the in-process
// implementation; the PostgreSQL implementation, shared by all replicas, comes with the
// connectors schema of milestone M3 and implements the same Leaser interface.
package lease

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/guard"
)

// ErrHeld means another owner holds the lease.
var ErrHeld = errors.New("lease: held by another owner")

// ErrLost means the lease expired or was taken while its holder was working.
var ErrLost = errors.New("lease: lost")

// Leaser grants leases. Every method is safe for concurrent use across replicas.
type Leaser interface {
	// Acquire takes the lease for key if it is free or expired. It reports false when
	// another owner holds it. Acquiring a lease one already holds renews it.
	Acquire(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	// Renew extends a lease the owner holds. It reports false when the owner lost it.
	Renew(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	// Release frees the lease if the owner still holds it.
	Release(ctx context.Context, key, owner string) error
}

// Held is a lease that Hold holds on behalf of the work it runs.
type Held struct {
	l     Leaser
	key   string
	token string
	ttl   time.Duration
}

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
		return fmt.Errorf("lease: acquire %s: %w", key, err)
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
	done := make(chan struct{})
	renewed := make(chan struct{})
	go func() {
		defer close(renewed)
		ticker := time.NewTicker(ttl / 3)
		defer ticker.Stop()
		lastOK := time.Now()
		for {
			select {
			case <-done:
				return
			case <-workCtx.Done():
				return
			case <-ticker.C:
				renewCtx, cancelRenew := context.WithTimeout(workCtx, ttl/3)
				ok, err := l.Renew(renewCtx, key, h.token, ttl)
				cancelRenew()
				switch {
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
	err = guard.Run(func() error { return fn(workCtx, h) })
	close(done)
	<-renewed
	if cause := context.Cause(workCtx); errors.Is(cause, ErrLost) {
		return fmt.Errorf("lease %s: %w", key, errors.Join(cause, err))
	}
	return err
}

// Memory is a Leaser for one process: replicas in different processes do not see it.
type Memory struct {
	// Now returns the current time; nil means time.Now. Tests set it to move time.
	Now func() time.Time

	mu     sync.Mutex
	leases map[string]entry
}

type entry struct {
	owner   string
	expires time.Time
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
	if e, ok := m.leases[key]; ok && e.owner != owner && now.Before(e.expires) {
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
