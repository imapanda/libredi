package jobs

import (
	"context"
	"encoding/json"
	"reflect"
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
}

type memEntry struct {
	id        string
	message   json.RawMessage
	enqueued  time.Time
	visibleAt time.Time
	attempts  int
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
func (m *Memory) Claim(_ context.Context, queue string, limit int, lease time.Duration, skip ...json.RawMessage) ([]ClaimedJob, error) {
	if err := CheckQueue(queue); err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	var out []ClaimedJob
	for _, e := range m.named(queue).entries {
		if len(out) == limit {
			break
		}
		if e.visibleAt.After(now) || containsAny(e.message, skip) {
			continue
		}
		e.attempts++
		e.visibleAt = now.Add(lease)
		out = append(out, ClaimedJob{Claim: Claim{Queue: queue, ID: e.id, Attempt: e.attempts},
			Message: slices.Clone(e.message), EnqueuedAt: e.enqueued, LeaseEndsAt: e.visibleAt})
	}
	return out, nil
}

// containsAny reports whether one of the objects in parts is contained in message, as the jsonb
// operator @> has it for the objects and the plain values that a job is described with.
func containsAny(message json.RawMessage, parts []json.RawMessage) bool {
	if len(parts) == 0 {
		return false
	}
	var whole any
	if json.Unmarshal(message, &whole) != nil {
		return false
	}
	return slices.ContainsFunc(parts, func(raw json.RawMessage) bool {
		var part any
		return json.Unmarshal(raw, &part) == nil && contains(whole, part)
	})
}

func contains(whole, part any) bool {
	p, ok := part.(map[string]any)
	if !ok {
		return reflect.DeepEqual(whole, part)
	}
	w, ok := whole.(map[string]any)
	if !ok {
		return false
	}
	for name, value := range p {
		if in, has := w[name]; !has || !contains(in, value) {
			return false
		}
	}
	return true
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
		q.entries = append(q.entries, &memEntry{id: strconv.FormatInt(m.next, 10), message: slices.Clone(o.Message), enqueued: now, visibleAt: now})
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
	e.visibleAt = m.now().Add(delay)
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
	e.visibleAt = m.now().Add(delay)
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
	q.dead = append(q.dead, DeadLetter{ID: e.id, Message: e.message, Reason: reason, Attempts: e.attempts})
	m.sendLocked(then)
	return true, nil
}

// Stats implements Queue.
func (m *Memory) Stats(ctx context.Context, queue string) (Stats, error) {
	s, err := m.Waiting(ctx, queue)
	s.DeadLettered = int64(len(m.Dead(queue)))
	return s, err
}

// Waiting implements Queue.
func (m *Memory) Waiting(_ context.Context, queue string) (Stats, error) {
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
		if age := int64(now.Sub(e.enqueued).Seconds()); age > s.OldestAgeSeconds {
			s.OldestAgeSeconds = age
		}
	}
	return s, nil
}

// Dead returns the jobs given up on in queue, for tests.
func (m *Memory) Dead(queue string) []DeadLetter {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.named(queue).dead)
}
