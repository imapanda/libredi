package service

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// DefaultRetryFor is how long a delivery that fails for what may pass (the partner's server down,
// the relay refusing for now) is tried again, from when its job was sent: a night, and the morning
// it takes a person to see it.
const DefaultRetryFor = 24 * time.Hour

// endAfter is how long an endpoint must have been down for the deliveries past retryFor that wait for
// it to end without a try of their own. A shorter outage says little of a job that waited elsewhere:
// the connectors stopped for a day, and the server down for a minute when they come back.
const endAfter = 30 * time.Minute

// quietOutage is how long after its next try was due, and after a delivery last asked for it, an
// endpoint that is down is forgotten. The deliveries that wait for it come back within some minutes.
const quietOutage = 30 * time.Minute

// minWait is the least a delivery waits for an endpoint that is down without trying it: thousands of
// them would otherwise come back every few seconds at the start of an outage, each for two
// statements of the database.
const minWait = 30 * time.Second

// outages remembers the endpoints whose last delivery failed for what may pass, in this replica.
// One delivery at a time tries such an endpoint again; the others wait, without a connection each.
type outages struct {
	// most is how many endpoints that are down may be tried at once, when set. A server that hangs
	// holds a worker for minutes at each try: enough of them would leave none for the others. The own
	// tries of deliveries have as many places of theirs.
	most int
	mu   sync.Mutex
	down map[string]*outage // by senderKey, so as many as the destinations at most
	own  map[*probe]bool    // the own tries under way
}

// mostRemembered bounds the deliveries remembered of one outage.
const mostRemembered = 10_000

type outage struct {
	since  time.Time
	next   time.Time // no try before
	trying *probe    // the delivery that tries it, if any
	queued time.Time // since when it waits for one of the places (most), zero when it does not
	asked  time.Time // the last time one of its deliveries asked for it
	last   error     // what its last delivery failed with
	// answered says that the server did answer the last one, with an error that may pass. It may be for
	// that file only, such as an ERP that fails on every invoice and takes the orders: so each delivery
	// has a try of its own (own), and only then waits for the endpoint.
	answered bool
	own      map[string]bool // the deliveries that had it, by job
}

// probe is a try of an endpoint that is down: the one that the others wait for, or with no outage the
// own try of a delivery.
type probe struct {
	outage *outage
	since  time.Time
}

// turn is how long a delivery to the endpoint waits before it may try it. Zero lets it try: with a
// probe when the endpoint is down, and then the others wait until it gives the probe back (tried).
func (o *outages) turn(endpoint, job string, now time.Time) (wait time.Duration, try *probe) {
	o.mu.Lock()
	defer o.mu.Unlock()
	e := o.down[endpoint]
	switch {
	case e == nil:
		return 0, nil
	case e.answered && !e.own[job] && len(e.own) < mostRemembered:
		if o.most > 0 && o.owns(now) >= o.most {
			return minWait, nil
		}
		e.own[job] = true
		try := &probe{since: now}
		if o.own == nil {
			o.own = map[*probe]bool{}
		}
		o.own[try] = true
		return 0, try
	case e.trying != nil && now.Sub(e.trying.since) < deliveryTimeout: // beyond, its handler hangs
		return minWait, nil
	case now.Before(e.next):
		return e.next.Sub(now), nil
	}
	if e.queued.IsZero() {
		e.queued = now
	}
	e.asked = now
	if o.most > 0 && o.tries(now)+o.before(e, now) >= o.most {
		return minWait, nil
	}
	e.trying, e.queued = &probe{e, now}, time.Time{}
	return 0, e.trying
}

// before counts the endpoints that wait for a place for longer than e, and whose deliveries still come
// back for it: without it, those asked for most often would be tried again and again, and others never.
// The caller holds o.mu.
func (o *outages) before(e *outage, now time.Time) int {
	n := 0
	for _, other := range o.down {
		if !other.queued.IsZero() && other.queued.Before(e.queued) && now.Sub(other.asked) < 4*minWait {
			n++
		}
	}
	return n
}

// tries counts the endpoints that are tried at now. The caller holds o.mu.
func (o *outages) tries(now time.Time) int {
	n := 0
	for _, e := range o.down {
		if e.trying != nil && now.Sub(e.trying.since) < deliveryTimeout {
			n++
		}
	}
	return n
}

// owns counts the own tries at now. The caller holds o.mu.
func (o *outages) owns(now time.Time) int {
	n := 0
	for try := range o.own {
		if now.Sub(try.since) < deliveryTimeout {
			n++
		}
	}
	return n
}

// tried ends the try of a probe, whatever its outcome: a failure, a success, a panic.
func (o *outages) tried(try *probe) {
	o.mu.Lock()
	defer o.mu.Unlock()
	delete(o.own, try)
	if try.outage != nil && try.outage.trying == try { // another took its turn when it hangs
		try.outage.trying = nil
	}
}

// failed notes that a delivery failed for what may pass.
func (o *outages) failed(endpoint, job string, now time.Time, err error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.down == nil {
		o.down = map[string]*outage{}
	}
	e := o.down[endpoint]
	if e == nil {
		e = &outage{since: now, own: map[string]bool{}}
		o.down[endpoint] = e
	}
	_, asked := retry.AfterOf(err)
	// The next try is that of the last probe, or what the server asks for: the own tries of other
	// deliveries would put it off for ever.
	if next := now.Add(jobs.RetryDelayFor(err, now.Sub(e.since))); !now.Before(e.next) || asked && next.After(e.next) {
		e.next = next
	}
	var status webhook.StatusError
	e.last, e.answered = err, errors.As(err, &status) && status.Status != http.StatusTooManyRequests && !asked
	if len(e.own) < mostRemembered {
		e.own[job] = true
	}
}

// lasted is the error of the last delivery to an endpoint down for endAfter or more, nil otherwise, or
// while a delivery tries it: the server may be about to answer.
func (o *outages) lasted(endpoint string, now time.Time) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if e := o.down[endpoint]; e != nil && e.trying == nil && now.Sub(e.since) >= endAfter {
		return e.last
	}
	return nil
}

// forget removes the endpoints no delivery asked for in a while: none waits for these.
func (o *outages) forget(now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for endpoint, e := range o.down {
		if e.trying == nil && now.Sub(e.next) > quietOutage && now.Sub(e.asked) > quietOutage {
			delete(o.down, endpoint)
		}
	}
}

func (o *outages) over(endpoint string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	delete(o.down, endpoint)
}

// unansweredError ends a delivery past retryFor whose endpoint is still down. It holds the error of
// the last try, for its code, and does not say it: it may name the file of another message.
type unansweredError struct{ last error }

func (unansweredError) Error() string {
	return "the endpoint is down, and the time to try the delivery again is over"
}
func (e unansweredError) Unwrap() error { return e.last }

// waitsFor says whether a delivery may try its endpoint. An error gives the job back: to wait for an
// endpoint that is down, its attempt not counted, a little more than until the next try so that those
// that wait do not all come back at once; or to end, past retryFor, as each of a thousand deliveries
// would otherwise try the dead server five times more, one after the other, for days. A probe is the
// one try that the others wait for, to give back once it is over.
func (s *Service) waitsFor(job jobs.ClaimedJob, environment, endpoint string) (try *probe, err error) {
	now, key := s.clock(), senderKey(environment, endpoint)
	wait, try := s.outages.turn(key, job.ID, now)
	if wait <= 0 {
		return try, nil
	}
	// A job whose queue does not say when it was sent counts as an old one: it has no retryFor.
	if job.EnqueuedAt.IsZero() || now.Sub(job.EnqueuedAt) >= s.retryFor {
		if last := s.outages.lasted(key, now); last != nil {
			return nil, retry.Permanent(unansweredError{last})
		}
	}
	wait = max(wait, minWait)
	return nil, retry.After(fmt.Errorf("%w: endpoint %s does not answer for now", jobs.ErrBusy, endpoint), wait+rand.N(wait/2))
}

// errSilent is the last error of a mail server that took a mail and did not say so: that mail may have
// arrived (email.ErrUnconfirmed), those that wait for it have not been sent.
var errSilent = errors.New("the mail server does not answer")

// outcome notes what a delivery says of its endpoint. A refusal for good says that it answers, and a
// delivery longer than any may be that it hangs. The archive's failures, or a delivery cut by the
// service stopping, say nothing of it. A mail server that does not say whether it took a mail has ended
// that delivery for good, and the next ones wait for it all the same.
func (s *Service) outcome(ctx context.Context, environment, endpoint, job string, err error) {
	key := senderKey(environment, endpoint)
	cut := ctx.Err() != nil && !errors.Is(context.Cause(ctx), jobs.ErrTimeout)
	switch {
	case errors.Is(err, archive.ErrUnavailable), err != nil && cut:
	case errors.Is(err, email.ErrUnconfirmed):
		s.outages.failed(key, job, s.clock(), errSilent)
	case err == nil, retry.IsPermanent(err):
		s.outages.over(key)
	default:
		s.outages.failed(key, job, s.clock(), err)
	}
}
