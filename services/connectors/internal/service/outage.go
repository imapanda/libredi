package service

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// DefaultRetryFor is how long a delivery that fails for what may pass (the partner's server down,
// the relay refusing for now) is tried again, from when its job was sent: a night, and the morning
// it takes a person to see it.
const DefaultRetryFor = 24 * time.Hour

// probeTime is how long the other deliveries to an endpoint wait for the outcome of the one that
// tries it again.
const probeTime = time.Minute

// outages remembers the endpoints whose last delivery failed for what may pass, in this replica.
// One delivery at a time tries such an endpoint again; the others wait, without a connection each.
type outages struct {
	mu   sync.Mutex
	down map[string]outage // by senderKey, so as many as the destinations at most
}

type outage struct {
	since time.Time
	next  time.Time // no try before
}

// wait is how long a delivery to the endpoint waits before it may try it. Zero lets it try, and
// makes the others wait for its outcome.
func (o *outages) wait(endpoint string, now time.Time) time.Duration {
	o.mu.Lock()
	defer o.mu.Unlock()
	e, down := o.down[endpoint]
	if !down {
		return 0
	}
	if now.Before(e.next) {
		return e.next.Sub(now)
	}
	e.next = now.Add(probeTime)
	o.down[endpoint] = e
	return 0
}

func (o *outages) failed(endpoint string, now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.down == nil {
		o.down = map[string]outage{}
	}
	e, down := o.down[endpoint]
	if !down {
		e.since = now
	}
	e.next = now.Add(jobs.RetryDelay(now.Sub(e.since)))
	o.down[endpoint] = e
}

func (o *outages) over(endpoint string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	delete(o.down, endpoint)
}

// waitsFor is how long a delivery waits for an endpoint that is down, its attempt not counted: a
// little more than until the next try, so that those that wait do not all come back at once. Zero
// for a job past retryFor, or that does not say when it was sent: it is tried, and ends.
func (s *Service) waitsFor(job jobs.ClaimedJob, endpoint string) time.Duration {
	now := s.clock()
	if job.EnqueuedAt.IsZero() || now.Sub(job.EnqueuedAt) >= s.retryFor {
		return 0
	}
	wait := s.outages.wait(endpoint, now)
	if wait <= 0 {
		return 0
	}
	return wait + rand.N(wait/5+time.Second)
}

// outcome notes what a delivery says of its endpoint. A refusal for good says nothing of it, nor do
// the archive's failures and a delivery cut by the service stopping.
func (s *Service) outcome(ctx context.Context, environment, endpoint string, err error) {
	key, unreachable := senderKey(environment, endpoint), 0.0
	switch {
	case err == nil:
		s.outages.over(key)
	case retry.IsPermanent(err), errors.Is(err, archive.ErrUnavailable), ctx.Err() != nil:
		return
	default:
		s.outages.failed(key, s.clock())
		unreachable = 1
	}
	if s.metrics != nil {
		s.metrics.unreachable.Set(unreachable, endpoint, environment)
	}
}
