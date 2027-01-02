package lease

import (
	"context"
	"sync"
	"time"
)

// Limited is a Leaser whose replica holds a number of leases at once at most: with hundreds of
// endpoints due at the same moment (the start of a replica), their connections and buffers would
// otherwise all be open together. An endpoint waits for a place before it asks for its lease, so
// another replica with room may take its turn meanwhile.
type Limited struct {
	Leaser
	places chan struct{}

	mu   sync.Mutex
	held map[string]bool // by token: the leases that hold a place
}

// Limit bounds l to most leases at once.
func Limit(l Leaser, most int) *Limited {
	return &Limited{Leaser: l, places: make(chan struct{}, most), held: map[string]bool{}}
}

// Acquire implements Leaser. It waits for a place, unless the work is not due, then does not wait.
// A token is one caller's, as in Hold.
func (l *Limited) Acquire(ctx context.Context, key, owner string, ttl time.Duration) (bool, error) {
	l.mu.Lock()
	mine := l.held[owner]
	l.mu.Unlock()
	if mine {
		return l.Leaser.Acquire(ctx, key, owner, ttl)
	}
	// Another replica did the work: no place to wait for, behind servers that do not answer.
	if due, err := l.DueIn(ctx, key, replicaOf(owner)); err != nil || due > 0 {
		return false, err
	}
	select {
	case l.places <- struct{}{}:
	case <-ctx.Done():
		return false, ctx.Err()
	}
	ok, err := l.Leaser.Acquire(ctx, key, owner, ttl)
	if !ok || err != nil {
		<-l.places
		return ok, err
	}
	l.mu.Lock()
	l.held[owner] = true
	l.mu.Unlock()
	return true, nil
}

// Release implements Leaser: the place is free whatever becomes of the lease.
func (l *Limited) Release(ctx context.Context, key, owner string) error {
	l.mu.Lock()
	mine := l.held[owner]
	delete(l.held, owner)
	l.mu.Unlock()
	if mine {
		defer func() { <-l.places }()
	}
	return l.Leaser.Release(ctx, key, owner)
}
