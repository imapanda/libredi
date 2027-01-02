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
	// Quarantined reports whether this version of the file is set aside, left in place and not
	// released. One that was moved aside is not: back at its source, it was put there to be tried again.
	Quarantined(ctx context.Context, k Key) (bool, error)
	// QuarantinedOf returns, in one read, what Quarantined says of each version of a file of the
	// endpoint: a poll asks once, however many files it lists.
	QuarantinedOf(ctx context.Context, endpoint string) (func(Key) bool, error)
	// Failed records one more failure in a row of the file, with the code of its cause, and
	// returns how many in a row it has now. A file a person released, or put back where it was moved
	// from, starts again from one.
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

// skipped says that the file is at its source and not to be offered.
func (e *entry) skipped() bool { return e.quarantined && !e.released && e.where == "" }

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
	return e != nil && e.skipped(), nil
}

// QuarantinedOf implements Store.
func (m *Memory) QuarantinedOf(_ context.Context, endpoint string) (func(Key) bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	set := map[Key]bool{}
	for k, e := range m.files {
		if k.Endpoint == endpoint && e.skipped() {
			set[k] = true
		}
	}
	return func(k Key) bool {
		k.ModTime = k.ModTime.UTC().Round(0)
		return set[k]
	}, nil
}

// Failed implements Store.
func (m *Memory) Failed(_ context.Context, k Key, code string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.get(k)
	if e.quarantined && !e.skipped() { // released or put back, then failing again: counted from scratch
		e.failures, e.quarantined, e.released, e.where = 0, false, false, ""
	}
	e.failures++
	e.code, e.last = code, time.Now()
	return e.failures, nil
}

// Quarantine implements Store.
func (m *Memory) Quarantine(_ context.Context, k Key, code, where string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.get(k)
	e.quarantined, e.released, e.code, e.where, e.last = true, false, code, where, time.Now()
	e.failures = max(e.failures, 1) // as the table's row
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
	// StoreFailed, when set, is told of an error of the store. The source goes on without it: a
	// file is taken as if it were not set aside, and its failure is not counted.
	StoreFailed func(err error)
}

func (p *Policy) storeFailed(err error) {
	if err != nil && p.StoreFailed != nil {
		p.StoreFailed(err)
	}
}

// Skip reports whether the file is set aside. A store that cannot answer does not stop the
// source: the file is taken as if it were not.
func (p *Policy) Skip(ctx context.Context, k Key) bool {
	if p == nil || p.Store == nil {
		return false
	}
	q, err := p.Store.Quarantined(ctx, k)
	p.storeFailed(err)
	return err == nil && q
}

// Skipper reads once which files of the endpoint are set aside, for one poll: it reports
// whether a file is. A store that cannot answer does not stop the source.
func (p *Policy) Skipper(ctx context.Context, endpoint string) func(Key) bool {
	none := func(Key) bool { return false }
	if p == nil || p.Store == nil {
		return none
	}
	skip, err := p.Store.QuarantinedOf(ctx, endpoint)
	p.storeFailed(err)
	if err != nil {
		return none
	}
	return skip
}

// Remembers reports whether the policy keeps the failures and the files set aside: without a
// store, a file refused for good is moved aside when its source can, and offered again
// otherwise.
func (p *Policy) Remembers() bool { return p != nil && p.Store != nil }

// Failed records a failure of the file, and reports whether it is to be set aside now: refused
// for good, or failed MaxFailures times in a row. A file refused for good is set aside even
// without a store, or when the store fails: trying it again cannot help.
func (p *Policy) Failed(ctx context.Context, k Key, code string, forGood bool) bool {
	if p == nil || p.Store == nil {
		return forGood
	}
	n, err := p.Store.Failed(ctx, k, code)
	p.storeFailed(err)
	if forGood {
		return true
	}
	if err != nil {
		return false
	}
	limit := p.MaxFailures
	if limit <= 0 {
		limit = DefaultMaxFailures
	}
	return n >= limit
}

// SetAside records the file as quarantined, where its source put it ("" when left in place).
// Quarantined is told of it even when the store fails: the file may have moved all the same.
func (p *Policy) SetAside(ctx context.Context, k Key, code, where string) error {
	if p == nil {
		return nil
	}
	var err error
	if p.Store != nil {
		err = p.Store.Quarantine(ctx, k, code, where)
		p.storeFailed(err)
	}
	if p.Quarantined != nil {
		p.Quarantined(k, code, where)
	}
	return err
}

// Taken forgets the failures of a file the source took.
func (p *Policy) Taken(ctx context.Context, k Key) {
	if p != nil && p.Store != nil {
		p.storeFailed(p.Store.Cleared(ctx, k))
	}
}

// Prune forgets the failures of files not seen failing for failedFor and not set aside, and the
// files set aside for quarantinedFor: the rows of files that went from their source do not stay
// for ever. A file set aside and still at its source is tried again then, and set aside again.
func (m *Memory) Prune(_ context.Context, failedFor, quarantinedFor time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	for k, e := range m.files {
		age := time.Since(e.last)
		if (!e.quarantined && age > failedFor) || (e.quarantined && age > quarantinedFor) {
			delete(m.files, k)
			n++
		}
	}
	return n, nil
}

const (
	// PruneAge is how long the failures of a file not set aside are kept without a new one.
	PruneAge = 30 * 24 * time.Hour
	// QuarantineAge is how long a file set aside is remembered.
	QuarantineAge = 90 * 24 * time.Hour
)
