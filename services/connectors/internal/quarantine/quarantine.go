// Package quarantine keeps count of the files a source endpoint fails to take, and sets aside
// those that keep failing (#275), so that a file refused on every poll is not downloaded,
// archived and offered again for ever.
//
// A file is known by its endpoint, its name, its size and its modification time: a file that
// changes is a new one, taken again from scratch. Its failures in a row are counted for every
// replica and kept across restarts (Postgres); once it reaches the limit, or at once when it is
// refused for good (the intake's 413: over what its partner may send), it is quarantined: set
// aside by its source (a quarantine folder, the error folder of a drop folder) or left in place,
// and never offered again until a person releases it or it changes.
package quarantine

import (
	"context"
	"sync"
	"time"
)

// DefaultMaxFailures is how many polls in a row a file may fail before it is quarantined.
const DefaultMaxFailures = 5

// Key names one version of a file at a source endpoint.
type Key struct {
	Endpoint string // the endpoint's identity in its source (its name, in its environment)
	Name     string // the file's name at the source
	Size     int64
	ModTime  time.Time
}

// Store keeps the failures and the quarantine of the files of the source endpoints.
type Store interface {
	// Quarantined reports whether this version of the file is set aside and not released.
	Quarantined(ctx context.Context, k Key) (bool, error)
	// Failed records one more failure in a row of the file, with the code of its cause, and
	// returns how many in a row it has now.
	Failed(ctx context.Context, k Key, code string) (int, error)
	// Quarantine records the file as set aside, with the code of its last failure and where it
	// went (empty: left in place).
	Quarantine(ctx context.Context, k Key, code, where string) error
	// Cleared forgets the failures of a file that was taken.
	Cleared(ctx context.Context, k Key) error
}

// Memory is a Store of one process: for tests, and for a service without a database, where
// replicas do not share it (a single replica, as the leases already require then).
type Memory struct {
	mu    sync.Mutex
	files map[Key]*entry
}

type entry struct {
	failures    int
	code, where string
	quarantined bool
	released    bool
	last        time.Time // of the last failure
}

func (m *Memory) get(k Key) *entry {
	k.ModTime = k.ModTime.UTC().Round(0)
	if m.files == nil {
		m.files = map[Key]*entry{}
	}
	e := m.files[k]
	if e == nil {
		e = &entry{}
		m.files[k] = e
	}
	return e
}

// Quarantined implements Store.
func (m *Memory) Quarantined(_ context.Context, k Key) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k.ModTime = k.ModTime.UTC().Round(0)
	e := m.files[k]
	return e != nil && e.quarantined && !e.released, nil
}

// Failed implements Store.
func (m *Memory) Failed(_ context.Context, k Key, code string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.get(k)
	e.failures++
	e.code, e.last = code, time.Now()
	return e.failures, nil
}

// Quarantine implements Store.
func (m *Memory) Quarantine(_ context.Context, k Key, code, where string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.get(k)
	e.quarantined, e.released, e.code, e.where = true, false, code, where
	return nil
}

// Cleared implements Store.
func (m *Memory) Cleared(_ context.Context, k Key) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	k.ModTime = k.ModTime.UTC().Round(0)
	delete(m.files, k)
	return nil
}

// Release lets a quarantined file be taken again, with its count back at zero.
func (m *Memory) Release(_ context.Context, k Key) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.get(k)
	e.released, e.failures = true, 0
	return nil
}

// Policy is what a source does with the failures of its files.
type Policy struct {
	Store       Store
	MaxFailures int // DefaultMaxFailures when zero
	// Quarantined, when set, is told once of each file set aside: to log and count it.
	Quarantined func(k Key, code, where string)
}

// Skip reports whether the file is set aside. A store that cannot answer does not stop the
// source: the file is taken as if it were not.
func (p *Policy) Skip(ctx context.Context, k Key) bool {
	if p == nil || p.Store == nil {
		return false
	}
	q, err := p.Store.Quarantined(ctx, k)
	return err == nil && q
}

// Failed records a failure of the file, and reports whether it is to be set aside now: refused
// for good, or failed MaxFailures times in a row.
func (p *Policy) Failed(ctx context.Context, k Key, code string, forGood bool) bool {
	if p == nil || p.Store == nil {
		return false
	}
	n, err := p.Store.Failed(ctx, k, code)
	if forGood {
		return true // whatever the store says: trying again cannot help
	}
	if err != nil {
		return false
	}
	limit := p.MaxFailures
	if limit <= 0 {
		limit = DefaultMaxFailures
	}
	return forGood || n >= limit
}

// SetAside records the file as quarantined, where its source put it ("" when left in place).
func (p *Policy) SetAside(ctx context.Context, k Key, code, where string) error {
	if p == nil || p.Store == nil {
		return nil
	}
	if err := p.Store.Quarantine(ctx, k, code, where); err != nil {
		return err
	}
	if p.Quarantined != nil {
		p.Quarantined(k, code, where)
	}
	return nil
}

// Taken forgets the failures of a file the source took.
func (p *Policy) Taken(ctx context.Context, k Key) {
	if p != nil && p.Store != nil {
		_ = p.Store.Cleared(ctx, k)
	}
}

// Prune forgets the failures of files not seen failing for olderThan and never set aside.
func (m *Memory) Prune(_ context.Context, olderThan time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	for k, e := range m.files {
		if !e.quarantined && time.Since(e.last) > olderThan {
			delete(m.files, k)
			n++
		}
	}
	return n, nil
}

// PruneAge is how long the failures of a file not set aside are kept without a new one.
const PruneAge = 30 * 24 * time.Hour
