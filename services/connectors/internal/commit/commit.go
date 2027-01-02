// Package commit marks the step of a delivery that cannot be undone: from the moment the file
// leaves for good (the end of a mail, the request of a webhook, the rename on a server) until the
// destination has answered. A delivery stopped there may have reached its destination without
// anyone knowing, and is then sent again. So a service that stops lets this step end, and lets no
// new one begin.
package commit

import (
	"context"
	"errors"
	"sync"
)

// ErrStopping is the error of Begin once the service stops: nothing was sent.
var ErrStopping = errors.New("the service is stopping: the file was not sent")

// Marker follows the steps of one piece of work. Its zero value is ready to use.
type Marker struct {
	mu     sync.Mutex
	steps  int
	closed bool
	idle   chan struct{} // made by Close, closed when no step is under way
}

// Close lets no new step begin. The channel it returns is closed once none is under way.
func (m *Marker) Close() <-chan struct{} {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.closed {
		m.closed, m.idle = true, make(chan struct{})
		if m.steps == 0 {
			close(m.idle)
		}
	}
	return m.idle
}

func (m *Marker) begin() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return ErrStopping
	}
	m.steps++
	return nil
}

func (m *Marker) end() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.steps--; m.steps == 0 && m.closed {
		close(m.idle)
	}
}

type key struct{}

// With returns a context whose work marks its steps on m.
func With(ctx context.Context, m *Marker) context.Context { return context.WithValue(ctx, key{}, m) }

// Begin marks the start of such a step, and returns what marks its end, to be called once. It
// fails with ErrStopping when the service stops: the file must not leave then. Without a Marker in
// ctx it does nothing.
func Begin(ctx context.Context) (end func(), err error) {
	m, ok := ctx.Value(key{}).(*Marker)
	if !ok {
		return func() {}, nil
	}
	if err := m.begin(); err != nil {
		return nil, err
	}
	return m.end, nil
}
