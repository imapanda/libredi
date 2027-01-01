// Package commit marks the step of a delivery that cannot be undone: from the moment the file
// leaves for good (the end of a mail, the request of a webhook, the rename on a server) until the
// destination has answered. A delivery stopped there may have reached its destination without
// anyone knowing, and is then sent again. So a service that stops gives this step a little more
// time than the rest.
package commit

import (
	"context"
	"sync/atomic"
)

// Marker says whether the work it follows is in such a step. Its zero value is ready to use.
type Marker struct{ steps atomic.Int32 }

// Active reports whether a step is under way.
func (m *Marker) Active() bool { return m.steps.Load() > 0 }

type key struct{}

// With returns a context whose work marks its steps on m.
func With(ctx context.Context, m *Marker) context.Context { return context.WithValue(ctx, key{}, m) }

// Begin marks the start of such a step, and returns what marks its end, to be called once. Without
// a Marker in ctx it does nothing.
func Begin(ctx context.Context) (end func()) {
	m, ok := ctx.Value(key{}).(*Marker)
	if !ok {
		return func() {}
	}
	m.steps.Add(1)
	return func() { m.steps.Add(-1) }
}
