package remote

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// maxUses is how many deliveries share a session: some servers limit what one may do, and it holds a
// little of each.
const maxUses = 100

// pushSession is a session that deliveries use one after the other.
type pushSession struct {
	Session
	end    context.CancelFunc // of the context the session was dialled with
	unbind func() bool        // from the delivery that uses it
	expire *time.Timer        // while it is idle
	uses   int
}

func (s *pushSession) close() {
	_ = s.Session.Close()
	s.end()
}

// look opens the session of a delivery and asks for the target in it (delivered). A session left by
// another delivery may have been closed by the server since, or be logged out, which its first request
// tells in as many ways as there are servers: whatever it answers but the state of the target, a new one
// takes its place, and the delivery fails for its own reasons only. No session when none opens.
func (p *Pusher) look(ctx context.Context, target string, ref archive.Ref) (*pushSession, int64, bool, error) {
	if s := p.take(ctx); s != nil {
		size, same, err := delivered(s, target, ref)
		if err == nil || errors.Is(err, ErrConflict) || ctx.Err() != nil {
			return s, size, same, err
		}
		p.done(s, false)
		p.Close() // the others are in the same state, as likely as not
	}
	s, err := p.dial(ctx)
	if err != nil {
		return nil, 0, false, err
	}
	size, same, err := delivered(s, target, ref)
	return s, size, same, err
}

// dial opens a session that outlives ctx, which the dial itself does not.
func (p *Pusher) dial(ctx context.Context) (*pushSession, error) {
	life, end := context.WithCancel(context.WithoutCancel(ctx))
	stop := context.AfterFunc(ctx, end)
	session, err := p.Dial(life)
	if err != nil {
		end()
		return nil, fmt.Errorf("connect: %w", classify(err))
	}
	s := &pushSession{Session: session, end: end}
	if !stop() {
		s.close()
		return nil, fmt.Errorf("connect: %w", context.Cause(ctx))
	}
	s.bind(ctx)
	return s, nil
}

// bind closes the session once the delivery that uses it is out of time, and ends the connection that it
// may be opening for the content of a file.
func (s *pushSession) bind(ctx context.Context) {
	s.uses++
	s.unbind = context.AfterFunc(ctx, s.close)
}

// take gives the idle session used last, nil when there is none. The idle sessions are closed under the
// lock, so that the one that takes their place opens after: a server may count them.
func (p *Pusher) take(ctx context.Context) *pushSession {
	p.mu.Lock()
	defer p.mu.Unlock()
	for n := len(p.idle); n > 0; n = len(p.idle) {
		s := p.idle[n-1]
		p.idle = p.idle[:n-1]
		if s.expire.Stop() {
			s.bind(ctx)
			return s
		}
		s.close() // its time is over
	}
	return nil
}

// done ends the use of a session, which the next delivery takes over when this one went well.
func (p *Pusher) done(s *pushSession, well bool) {
	if !s.unbind() || !well || p.KeepOpen <= 0 || s.uses >= maxUses {
		s.close()
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s.expire = time.AfterFunc(p.KeepOpen, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if i := slices.Index(p.idle, s); i >= 0 { // not taken meanwhile
			p.idle = slices.Delete(p.idle, i, i+1)
			s.close()
		}
	})
	p.idle = append(p.idle, s)
}

// Close closes the sessions that wait for a delivery. The pusher goes on: for a poll of the same
// account, which the server may allow one session at a time.
func (p *Pusher) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, s := range p.idle {
		s.expire.Stop()
		s.close()
	}
	p.idle = nil
}
