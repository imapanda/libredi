package jobs

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"sync"
	"time"
)

// Memory is a Queue in the memory of one process, for tests and a single machine. Now,
// when set, is its clock, so a test can run a lease out without waiting.
type Memory struct {
	Now func() time.Time

	mu     sync.Mutex
	next   int64
	queues map[string]*memQueue
}

type memQueue struct {
	entries []*memEntry
	dead    []DeadLetter
	at      cursor
}

type memEntry struct {
	id        string
	group     string
	message   json.RawMessage
	enqueued  time.Time
	visibleAt time.Time
	attempts  int
	claimed   bool // once at least, whatever attempts says since a Defer
	committed bool
}

func (m *Memory) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

func (m *Memory) named(q string) *memQueue {
	if m.queues == nil {
		m.queues = map[string]*memQueue{}
	}
	if m.queues[q] == nil {
		m.queues[q] = &memQueue{}
	}
	return m.queues[q]
}

func (m *Memory) held(c Claim) (*memQueue, *memEntry) {
	q := m.named(c.Queue)
	for _, e := range q.entries {
		if e.id == c.ID && e.attempts == c.Attempt { // the attempt alone fences, as read_ct does
			return q, e
		}
	}
	return q, nil
}

// Send implements Queue.
func (m *Memory) Send(_ context.Context, queue string, message json.RawMessage, delay time.Duration) (string, error) {
	if err := CheckQueue(queue); err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.next++
	now := m.now()
	id := strconv.FormatInt(m.next, 10)
	q := m.named(queue)
	q.entries = append(q.entries, &memEntry{id: id, message: slices.Clone(message), enqueued: now, visibleAt: now.Add(delay)})
	return id, nil
}

// Claim implements Queue.
func (m *Memory) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	return m.ClaimExcept(ctx, queue, limit, lease, nil)
}

// ClaimExcept implements Queue.
func (m *Memory) ClaimExcept(_ context.Context, queue string, limit int, lease time.Duration, leaveOut []string) ([]ClaimedJob, error) {
	if err := CheckQueue(queue); err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	q := m.named(queue)
	var out []ClaimedJob
	for len(out) < limit {
		readFirst := q.at.readFirst(now)
		e := q.next(now, readFirst, leaveOut)
		if e == nil {
			q.at.answered(now, readFirst, false, false, "")
			break
		}
		again := e.claimed
		e.claimed = true
		e.attempts++
		e.visibleAt = now.Add(lease)
		q.at.answered(now, readFirst, true, again, e.group)
		out = append(out, ClaimedJob{Claim: Claim{Queue: queue, ID: e.id, Attempt: e.attempts},
			Message: slices.Clone(e.message), Group: e.group, EnqueuedAt: e.enqueued, LeaseEndsAt: e.visibleAt,
			Committed: e.committed})
	}
	return out, nil
}

// next is the ready job the claim statement would take.
func (q *memQueue) next(now time.Time, readFirst bool, leaveOut []string) *memEntry {
	pick := func(read bool, after string) (first *memEntry) {
		// A group after the last one served comes before the others.
		order := func(e *memEntry) (bool, string) { return e.group <= after, e.group }
		for _, e := range q.entries {
			if e.visibleAt.After(now) || e.claimed != read || slices.Contains(leaveOut, e.group) {
				continue
			}
			if first == nil {
				first = e
				continue
			}
			wraps, group := order(e)
			firstWraps, firstGroup := order(first)
			if wraps != firstWraps {
				if firstWraps {
					first = e
				}
				continue
			}
			if group < firstGroup || group == firstGroup && e.visibleAt.Before(first.visibleAt) {
				first = e
			}
		}
		return first
	}
	read, fresh := pick(true, q.at.readAfter), pick(false, q.at.freshAfter)
	if fresh == nil || readFirst && read != nil {
		return read
	}
	return fresh
}

// Extend implements Queue.
func (m *Memory) Extend(_ context.Context, c Claim, lease time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, e := m.held(c)
	if e == nil {
		return false, nil
	}
	e.visibleAt = m.now().Add(lease)
	return true, nil
}

// Commit implements Queue.
func (m *Memory) Commit(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	kept, err := m.Extend(ctx, c, lease)
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, e := m.held(c); e != nil && kept {
		e.committed = true
	}
	return kept, err
}

// Complete implements Queue.
func (m *Memory) Complete(_ context.Context, c Claim, then ...Outgoing) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q, e := m.held(c)
	if e == nil {
		return false, nil
	}
	q.entries = slices.DeleteFunc(q.entries, func(x *memEntry) bool { return x == e })
	m.sendLocked(then)
	return true, nil
}

// sendLocked adds the outgoing messages; m.mu is held.
func (m *Memory) sendLocked(out []Outgoing) {
	now := m.now()
	for _, o := range out {
		m.next++
		q := m.named(o.Queue)
		q.entries = append(q.entries, &memEntry{id: strconv.FormatInt(m.next, 10), group: o.Group, message: slices.Clone(o.Message), enqueued: now, visibleAt: now})
	}
}

// Release implements Queue.
func (m *Memory) Release(_ context.Context, c Claim, delay time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, e := m.held(c)
	if e == nil {
		return false, nil
	}
	e.visibleAt, e.committed = m.now().Add(delay), false
	return true, nil
}

// Defer implements Queue.
func (m *Memory) Defer(_ context.Context, c Claim, delay time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, e := m.held(c)
	if e == nil || e.attempts == 0 {
		return false, nil
	}
	e.attempts--
	e.visibleAt, e.committed = m.now().Add(delay), false
	return true, nil
}

// DeadLetter implements Queue.
func (m *Memory) DeadLetter(_ context.Context, c Claim, reason string, then ...Outgoing) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q, e := m.held(c)
	if e == nil {
		return false, nil
	}
	q.entries = slices.DeleteFunc(q.entries, func(x *memEntry) bool { return x == e })
	q.dead = append(q.dead, DeadLetter{ID: e.id, Message: e.message, Reason: storable(reason), Attempts: e.attempts})
	m.sendLocked(then)
	return true, nil
}

// Stats implements Queue.
func (m *Memory) Stats(_ context.Context, queue string) (Stats, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	q := m.named(queue)
	var s Stats
	for _, e := range q.entries {
		if e.visibleAt.After(now) {
			if e.attempts > 0 {
				s.InFlight++
			}
			continue
		}
		s.Depth++
		if age := int64(now.Sub(e.visibleAt).Seconds()); age > s.OldestAgeSeconds {
			s.OldestAgeSeconds = age
		}
	}
	s.DeadLettered = int64(len(q.dead))
	return s, nil
}

// Dead returns the jobs given up on in queue, for tests.
func (m *Memory) Dead(queue string) []DeadLetter {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.named(queue).dead)
}
