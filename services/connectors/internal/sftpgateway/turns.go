package sftpgateway

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

// turns shares the slots of the hook between the SFTPGo users. A free slot goes to each user that
// waits in turn, and to its oldest upload: a partner that uploads ten thousand files does not make
// the one order of another wait behind them. No more than perUser uploads of a user, and total of
// all, wait for a slot: one more is refused at once, and its file waits on the gateway's disk for the
// sweeper instead of holding a connection, a file and memory on both sides.
type turns struct {
	perUser, total int

	mu      sync.Mutex
	free    int
	queued  int
	waiting map[string][]*turn // user -> its uploads that wait, the oldest first
	order   []string           // the users that wait, the next to be served first
}

// turn is an upload that waits; granted closes when it has its slot.
type turn struct{ granted chan struct{} }

// errCrowded is an upload refused because too many wait, and errNoTurn one that waited too long.
var (
	errCrowded = errors.New("sftpgateway: too many uploads wait for their turn")
	errNoTurn  = errors.New("sftpgateway: no turn in time")
)

func newTurns(slots, perUser, total int) *turns {
	return &turns{free: slots, perUser: perUser, total: total, waiting: map[string][]*turn{}}
}

// take waits for a slot for an upload of user, for wait at most. The caller gives the slot back with
// done, once.
func (t *turns) take(ctx context.Context, user string, wait time.Duration) error {
	t.mu.Lock()
	if t.free > 0 { // then nobody waits: done hands a slot over before it frees one
		t.free--
		t.mu.Unlock()
		return nil
	}
	if t.queued >= t.total || len(t.waiting[user]) >= t.perUser {
		t.mu.Unlock()
		return errCrowded
	}
	mine := &turn{granted: make(chan struct{})}
	if len(t.waiting[user]) == 0 {
		t.order = append(t.order, user)
	}
	t.waiting[user] = append(t.waiting[user], mine)
	t.queued++
	t.mu.Unlock()

	timer := time.NewTimer(wait)
	defer timer.Stop()
	err := errNoTurn
	select {
	case <-mine.granted:
		return nil
	case <-ctx.Done():
		err = ctx.Err()
	case <-timer.C:
	}
	t.mu.Lock()
	left := slices.Index(t.waiting[user], mine)
	if left >= 0 {
		t.remove(user, left)
	}
	t.mu.Unlock()
	if left < 0 {
		t.done() // the slot came at the same moment: it is for another
	}
	return err
}

// done gives a slot back: to the next user that waits, or to the next upload that comes.
func (t *turns) done() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.queued == 0 {
		t.free++
		return
	}
	user := t.order[0]
	next := t.waiting[user][0]
	t.remove(user, 0)
	if len(t.waiting[user]) > 0 { // its next upload waits for the other users
		t.order = append(slices.Delete(t.order, 0, 1), user)
	}
	close(next.granted)
}

// remove takes the upload i of user out of the line, and the user with its last one. t.mu is held.
func (t *turns) remove(user string, i int) {
	t.queued--
	t.waiting[user] = slices.Delete(t.waiting[user], i, i+1)
	if len(t.waiting[user]) == 0 {
		delete(t.waiting, user)
		t.order = slices.Delete(t.order, slices.Index(t.order, user), slices.Index(t.order, user)+1)
	}
}

// depth is how many uploads wait for a slot.
func (t *turns) depth() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.queued
}
