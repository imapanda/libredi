package service

import (
	"context"
	"errors"
	"math/rand/v2"
	"strings"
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

// quietOutage is how long after its next try was due an endpoint that is down is forgotten. The
// deliveries that wait for it come back within some minutes of that time.
const quietOutage = 30 * time.Minute

// minWait is the least a delivery waits for an endpoint that is down without trying it: thousands of
// them would otherwise come back every few seconds at the start of an outage, each for two
// statements of the database.
const minWait = 30 * time.Second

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

// forget removes the endpoints no delivery tried for a while, and returns them: a delivery that
// waits for an endpoint tries it within minutes of its next try, so none waits for these.
func (o *outages) forget(now time.Time) []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	var forgotten []string
	for endpoint, e := range o.down {
		if now.Sub(e.next) > quietOutage {
			forgotten = append(forgotten, endpoint)
			delete(o.down, endpoint)
		}
	}
	return forgotten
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
	wait = max(wait, minWait)
	return wait + rand.N(wait/2)
}

// forgetOutages ends the outages no delivery tries any more.
func (s *Service) forgetOutages() {
	for _, key := range s.outages.forget(s.clock()) {
		if environment, endpoint, ok := strings.Cut(key, "/"); ok && s.metrics != nil {
			s.metrics.unreachable.Set(0, endpoint, environment)
		}
	}
}

// outcome notes what a delivery says of its endpoint. A refusal for good says that it answers, and
// the archive's failures or a delivery cut by the service stopping say nothing of it.
func (s *Service) outcome(ctx context.Context, environment, endpoint string, err error) {
	key, unreachable := senderKey(environment, endpoint), 0.0
	switch {
	case errors.Is(err, archive.ErrUnavailable), ctx.Err() != nil:
		return
	case err == nil, retry.IsPermanent(err):
		s.outages.over(key)
	default:
		s.outages.failed(key, s.clock())
		unreachable = 1
	}
	if s.metrics != nil {
		s.metrics.unreachable.Set(unreachable, endpoint, environment)
	}
}
