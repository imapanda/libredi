package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

const (
	checkTimeout = 2 * time.Second
	checkShared  = time.Second // how long the results serve every caller
)

// Front is the handler of the service from its start to its end. /healthz always answers: the
// process is there. /readyz says whether it can do its work: 503 while it starts, when a check
// fails, and as soon as it begins to stop. The other paths are answered by what Open gives, and
// before that refused with 503.
type Front struct {
	service string
	health  http.Handler
	log     *slog.Logger

	mu       sync.Mutex
	next     http.Handler
	checks   map[string]func(context.Context) error
	stopping bool

	checking sync.Mutex // one run of the checks at a time, whoever asks
	last     time.Time
	results  map[string]api.ReadinessChecks
}

// NewFront returns the handler of a service that starts.
func NewFront(service string, log *slog.Logger) *Front {
	return &Front{service: service, health: New(service), log: log}
}

// Open says that the service works: next answers, and /readyz runs the checks, by the name of the
// dependency each looks at.
func (f *Front) Open(next http.Handler, checks map[string]func(context.Context) error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.next, f.checks = next, checks
}

// Stop says that the service stops: it is no longer ready. What it was asked goes on.
func (f *Front) Stop() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stopping = true
}

func (f *Front) state() (next http.Handler, checks map[string]func(context.Context) error, stopping bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.next, f.checks, f.stopping
}

func (f *Front) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	next, _, stopping := f.state()
	switch {
	case r.URL.Path == "/healthz":
		f.health.ServeHTTP(w, r)
	case r.URL.Path == "/readyz" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		f.ready(w, r)
	case stopping:
		refuseWith(w, "SHUTTING_DOWN", "This replica is shutting down. Retry: another one will answer.")
	case next == nil:
		refuseWith(w, "STARTING", "This replica is starting. Retry in a moment.")
	default:
		next.ServeHTTP(w, r)
	}
}

func (f *Front) ready(w http.ResponseWriter, r *http.Request) {
	body := api.Readiness{Status: api.ReadinessStatusNotReady, Service: f.service, Checks: map[string]api.ReadinessChecks{}}
	if next, checks, stopping := f.state(); next != nil && !stopping {
		body.Checks = f.run(r.Context(), checks)
		_, _, stopping = f.state() // it may have begun to stop while the checks ran
		ok := !stopping
		for _, result := range body.Checks {
			ok = ok && result == api.ReadinessChecksOk
		}
		if ok {
			body.Status = api.ReadinessStatusReady
		}
	}
	status := http.StatusServiceUnavailable
	if body.Status == api.ReadinessStatusReady {
		status = http.StatusOK
	}
	text, err := json.Marshal(body)
	if err != nil {
		panic(err) // strings always marshal
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(text)))
	w.WriteHeader(status)
	if r.Method == http.MethodGet {
		_, _ = w.Write(text)
	}
}

// run runs the checks, once at a time and once a second at most: /readyz needs no secret, and must
// not become a way to load what it checks.
func (f *Front) run(ctx context.Context, checks map[string]func(context.Context) error) map[string]api.ReadinessChecks {
	f.checking.Lock()
	defer f.checking.Unlock()
	if f.results != nil && time.Since(f.last) < checkShared {
		return f.results
	}
	// Its results serve others: a caller that leaves does not end it.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), checkTimeout)
	defer cancel()
	results := make(map[string]api.ReadinessChecks, len(checks))
	for name, check := range checks {
		results[name] = api.ReadinessChecksOk
		if err := check(ctx); err != nil {
			results[name] = api.ReadinessChecksFailed
			obs.LogWarn(ctx, f.log, "readiness check failed", err, "check", name)
		}
	}
	f.last, f.results = time.Now(), results
	return results
}
