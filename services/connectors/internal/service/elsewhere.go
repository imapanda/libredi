package service

import (
	"context"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// environments are those a job may be of (contracts/jobs, envelope).
var environments = []string{"test", "production"}

const (
	// elsewhereInterval is how often a deployment says which environments it delivers for, and looks
	// whether another one delivers for the others.
	elsewhereInterval = 30 * time.Second
	// takingWithin is how long the queue may not answer the claims of a deployment before it says
	// that it delivers for none: its jobs then fail in the other ones, where a person sees them.
	takingWithin = 2 * time.Minute
)

// elsewhere remembers when a deployment that serves an environment this one does not was last there.
// The jobs of that environment are left to it, however long they wait: a backlog says nothing of
// whether it works (#872).
type elsewhere struct {
	mu   sync.Mutex
	from time.Time            // when this replica started
	last map[string]time.Time // by environment
}

// mayCome reports whether a job of an environment is still left to its deployment: for wait after it
// was sent, after this replica started, and after that deployment was last there.
func (e *elsewhere) mayCome(environment string, sent time.Time, wait time.Duration) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return time.Since(sent) < wait || time.Since(e.from) < wait ||
		time.Since(e.last[environment]) < max(wait, 3*elsewhereInterval) // it is looked for that often only
}

func (e *elsewhere) seen(environment string, at time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.last == nil {
		e.last = map[string]time.Time{}
	}
	e.last[environment] = at
}

// presence is lease.Presence.
type presence interface {
	Announce(ctx context.Context, names ...string) error
	Present(ctx context.Context, name string) (bool, error)
}

// servesNow reports whether this deployment delivers for an environment: to an endpoint of its
// configuration, or to one of AS2, which are in the database.
func (s *Service) servesNow(environment string) bool {
	return s.serves[environment] || s.as2.serves(environment)
}

// lookElsewhere says which environments this deployment delivers for, while it takes jobs, and looks
// for those of the others, every elsewhereInterval until ctx is done.
func (s *Service) lookElsewhere(ctx context.Context, there presence, taking func() bool) {
	// A queue has deployments of its own.
	name := func(environment string) string { return "deliver:" + s.queueNm + ":" + environment }
	ticker := time.NewTicker(elsewhereInterval)
	defer ticker.Stop()
	failing := false
	for ctx.Err() == nil {
		var names, here, others []string
		for _, environment := range environments { // each time: an AS2 endpoint may have been added
			if s.servesNow(environment) {
				here = append(here, name(environment))
			} else {
				others = append(others, environment)
			}
		}
		if taking() {
			names = here
		}
		err := there.Announce(ctx, names...)
		for _, environment := range others {
			if err != nil {
				break
			}
			var present bool
			if present, err = there.Present(ctx, name(environment)); present {
				s.elsewhere.seen(environment, time.Now())
			}
		}
		if err != nil && ctx.Err() == nil && !failing { // once: the leases and the queue say it too
			obs.LogWarn(ctx, s.log, "could not tell the other deployments which environments this one delivers for, nor look for theirs", err)
		}
		failing = err != nil
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}
