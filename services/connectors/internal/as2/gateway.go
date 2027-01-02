package as2

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"math"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// Gateway runs everything around the AS2 gateway, in each replica: it keeps the configuration up to
// date, takes what was received, sends the deliveries and carries the requests to the partners. The
// replicas share the work by leases; any of them may send.
type Gateway struct {
	Source    Source
	Folders   Folders
	Addresses Addresses
	Leases    lease.Leaser
	Owner     string
	Outbox    Outbox
	Inbox     *Inbox
	Relay     *Relay
	Log       *slog.Logger
	Metrics   *Metrics
	Now       func() time.Time
	// Serving is told of each active endpoint when the configuration is loaded: the service counts its files.
	Serving func(Endpoint)

	// ConfigEvery is how often a change is looked for (10 s), InboxEvery how often received files are
	// (3 s).
	ConfigEvery time.Duration
	InboxEvery  time.Duration

	mu       sync.RWMutex
	byID     map[string]Endpoint
	byName   map[string]Endpoint // environment/name
	problems map[string]Problem  // by endpoint id
	rendered *Rendered
	certs    []Certificate
	measured map[holder]bool
	revision string
	loaded   time.Time
	token    string
}

// Metrics are the figures of the gateway; nil counts nothing.
type Metrics struct {
	Ready      *obs.Metric // endpoint, environment
	Oldest     *obs.Metric // direction
	DaysLeft   *obs.Metric // as2_id, environment
	ConfigFail *obs.Metric
}

// MostEndpoints is how many AS2 endpoints the metrics tell apart: a thousand partners in each of the two
// environments, as many as have certificates (services/api, MAX_AS2_CERTIFICATES).
const MostEndpoints = 2000

// NewMetrics declares them.
func NewMetrics(r *obs.Registry) *Metrics {
	if r == nil {
		return nil
	}
	return &Metrics{
		Ready:      r.Gauge("libredi_as2_endpoint_ready", "1 for an AS2 endpoint the gateway serves, 0 for one it cannot (the log says why)", "endpoint", "environment").AtMost(MostEndpoints),
		Oldest:     r.Gauge("libredi_as2_oldest_file_age_seconds", "Age of the oldest file waiting in the folders of the AS2 gateway: to_send (the gateway has not taken it) or received (not recorded yet)", "direction"),
		DaysLeft:   r.Gauge("libredi_as2_certificate_days_left", "Days before the current certificate of an AS2 identifier in use expires, from 90 days on, negative after", "as2_id", "environment").AtMost(2 * MostEndpoints),
		ConfigFail: r.Counter("libredi_as2_configuration_errors_total", "Times the configuration of the AS2 gateway could not be read or written"),
	}
}

func (g *Gateway) now() time.Time {
	if g.Now != nil {
		return g.Now()
	}
	return time.Now()
}

// Names of the leases, one replica at a time for each.
const (
	configLease  = "as2-config"
	inboxLease   = "as2-inbox"
	janitorLease = "as2-janitor"
)

// reloadEvery loads the configuration again even without a change: a certificate that expires gives
// its place to the next one.
const reloadEvery = 15 * time.Minute

// Endpoint finds an endpoint by its id, disabled ones included.
func (g *Gateway) Endpoint(id string) (Endpoint, bool) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	e, ok := g.byID[id]
	return e, ok
}

// Find finds the active endpoint of an environment with this name.
func (g *Gateway) Find(environment, name string) (Endpoint, bool) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	e, ok := g.byName[environment+"/"+name]
	return e, ok
}

// Known reports whether the environment has an endpoint with this name, active or not.
func (g *Gateway) Known(environment, name string) bool {
	g.mu.RLock()
	defer g.mu.RUnlock()
	for _, e := range g.byID {
		if e.Environment == environment && e.Name == name {
			return true
		}
	}
	return false
}

// UnderWay finds the endpoint a delivery was handed over for, also when it was switched off since: the
// gateway has the message, and the partner perhaps.
func (g *Gateway) UnderWay(environment, name, key string) (Endpoint, bool) {
	if !g.Outbox.Knows(key) {
		return Endpoint{}, false
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	for _, e := range g.byID {
		if e.Environment == environment && e.Name == name {
			return e, true
		}
	}
	return Endpoint{}, false
}

// Serves reports whether an active endpoint serves the environment.
func (g *Gateway) Serves(environment string) bool {
	g.mu.RLock()
	defer g.mu.RUnlock()
	for _, e := range g.byName {
		if e.Environment == environment {
			return true
		}
	}
	return false
}

// Deliver sends a file through an endpoint: see Outbox.Deliver.
func (g *Gateway) Deliver(ctx context.Context, e Endpoint, d Delivery) (*Receipt, error) {
	g.mu.RLock()
	problem, bad := g.problems[e.ID]
	g.mu.RUnlock()
	// What the gateway has goes on to its end; nothing new goes out.
	if (bad || !e.Active) && !g.Outbox.Knows(d.Key) {
		return nil, fmt.Errorf("%w (%s)", ErrNotReady, cmp.Or(problem.Code, "DISABLED"))
	}
	return g.Outbox.Deliver(ctx, e, d)
}

// Refresh loads the configuration if it changed, and gives it to the gateway. What was loaded before
// stays in use when the database does not answer.
func (g *Gateway) Refresh(ctx context.Context) (err error) {
	// It reads the certificates of partners: a bug there does not end the service.
	defer obs.Recovered(&err)
	ctx, cancel := context.WithTimeout(ctx, time.Minute) // a connection that hangs must not end the loop
	defer cancel()
	token, err := relayToken(g.Folders.Config)
	if err != nil {
		return fmt.Errorf("as2: the folder of the gateway's configuration cannot be used: %w", err)
	}
	revision, err := g.Source.Revision(ctx)
	if err != nil {
		return fmt.Errorf("as2: the configuration could not be read: %w", err)
	}
	g.mu.RLock()
	stale := g.rendered == nil || revision != g.revision || g.now().Sub(g.loaded) > reloadEvery || token != g.token
	g.mu.RUnlock()
	if stale {
		if err := g.load(ctx, token); err != nil {
			return err
		}
	}
	g.mu.RLock()
	rendered := g.rendered
	g.mu.RUnlock()
	err = lease.Hold(ctx, g.Leases, configLease, g.Owner, time.Minute, func(ctx context.Context, _ *lease.Held) error {
		if !justChanged(g.Folders.Config, g.now()) {
			changed, err := rendered.Write(ctx, g.Folders)
			if changed {
				g.Log.Info("the AS2 gateway is given a new configuration", "version", rendered.Version, "endpoints", len(rendered.Ready))
			}
			if err != nil {
				return err
			}
		}
		return prune(g.Folders.Config, g.now()) // here, as another replica may be writing a version again
	})
	if err != nil && !errors.Is(err, lease.ErrHeld) {
		return fmt.Errorf("as2: the configuration could not be written for the gateway: %w", err)
	}
	return nil
}

// relayToken is what the gateway says to the relay, made by the first replica that needs it and kept with
// the configuration, in memory: every replica of the connectors reads it there.
func relayToken(config string) (string, error) {
	name := filepath.Join(config, tokenFile)
	for range 2 {
		text, err := readSmall(name)
		if err == nil && len(text) == 32 {
			return string(text), nil
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		if err := publishNew(config, tokenFile, strings.NewReader(randomName())); err != nil && !errors.Is(err, fs.ErrExist) {
			return "", err
		}
	}
	return "", errors.New("as2: the token of the relay cannot be read")
}

const tokenFile = "relay-token"

// Token is the one the gateway was given last.
func (g *Gateway) Token() string {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.token
}

func (g *Gateway) load(ctx context.Context, token string) error {
	c, err := g.Source.Load(ctx)
	if err != nil {
		return fmt.Errorf("as2: the configuration could not be read: %w", err)
	}
	addresses := g.Addresses
	addresses.Relay = strings.TrimSuffix(addresses.Relay, "/") + "/" + token
	rendered, err := Render(c, addresses, g.now())
	if err != nil {
		return err
	}
	byID, byName, problems := map[string]Endpoint{}, map[string]Endpoint{}, map[string]Problem{}
	for _, e := range c.Endpoints {
		byID[e.ID] = e
		if e.Active {
			byName[e.Environment+"/"+e.Name] = e
		}
	}
	for _, p := range rendered.Problems {
		problems[p.Endpoint.ID] = p
	}
	g.mu.Lock()
	before, known := g.byID, g.problems
	g.byID, g.byName, g.problems, g.rendered, g.certs = byID, byName, problems, &rendered, c.Certificates
	g.revision, g.loaded, g.token = c.Revision, g.now(), token
	g.mu.Unlock()
	for id, p := range problems {
		if was, said := known[id]; !said || was.Code != p.Code || was.Text != p.Text { // once, not at every load
			g.Log.Error("an AS2 endpoint cannot exchange", "endpoint", p.Endpoint.Name, "environment", p.Endpoint.Environment,
				"errorCode", p.Code, "reason", p.Text)
		}
	}
	if g.Metrics != nil {
		for id, e := range before {
			if now, still := byID[id]; !still || now.Name != e.Name || now.Environment != e.Environment || !now.Active {
				g.Metrics.Ready.Delete(e.Name, e.Environment) // gone or off: nobody expects it to work
			}
		}
		for _, e := range byName {
			if g.Serving != nil {
				g.Serving(e)
			}
			ready := 0.0
			if rendered.Ready[e.ID] {
				ready = 1
			}
			g.Metrics.Ready.Set(ready, e.Name, e.Environment)
		}
	}
	return nil
}

// Run works until ctx is done. The configuration is loaded before the rest starts, so that the first
// deliveries find their endpoint.
func (g *Gateway) Run(ctx context.Context, listener net.Listener, grace time.Duration) {
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := g.Relay.Serve(ctx, listener, grace); err != nil {
			obs.LogError(ctx, g.Log, "the relay of the AS2 gateway stopped", err)
		}
	})
	wg.Go(func() {
		loop(ctx, orDefault(g.ConfigEvery, 10*time.Second), func() {
			if err := g.Refresh(ctx); err != nil && ctx.Err() == nil {
				if g.Metrics != nil {
					g.Metrics.ConfigFail.Inc()
				}
				obs.LogError(ctx, g.Log, "the configuration of the AS2 gateway is not up to date", err)
			}
		})
	})
	wg.Go(func() {
		loop(ctx, orDefault(g.InboxEvery, 3*time.Second), func() { g.takeReceived(ctx) })
	})
	wg.Go(func() {
		loop(ctx, time.Minute, func() { // the alert waits a quarter of an hour, and there may be thousands of files
			if g.Metrics != nil {
				toSend, received := Backlog(g.Folders, g.now())
				g.Metrics.Oldest.Set(toSend.Seconds(), "to_send")
				g.Metrics.Oldest.Set(received.Seconds(), "received")
				g.measure()
			}
		})
	})
	wg.Go(func() {
		loop(ctx, time.Hour, func() {
			err := lease.Hold(ctx, g.Leases, janitorLease, g.Owner, 10*time.Minute, func(ctx context.Context, _ *lease.Held) error {
				n, err := Clean(ctx, g.Folders, g.now())
				if n > 0 {
					g.Log.Info("old files of the AS2 gateway removed", "files", n)
				}
				return err
			})
			if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
				obs.LogWarn(ctx, g.Log, "could not clean the folders of the AS2 gateway", err)
			}
		})
	})
	wg.Wait()
}

// warnFrom is when a certificate is measured: before, nobody has anything to do, and hundreds of
// partners would be as many series.
const warnFrom = 90 * 24 * time.Hour

// measure says how long the current certificates of the identifiers in use still have, near their end.
// Those of an endpoint that is gone or off are forgotten, and warn nobody.
func (g *Gateway) measure() {
	g.mu.Lock()
	defer g.mu.Unlock()
	used := map[holder]bool{}
	for _, e := range g.byName {
		used[holder{e.Settings.AS2From, e.Environment}] = true
		used[holder{e.Settings.AS2To, e.Environment}] = true
	}
	measured := map[holder]bool{}
	for _, c := range g.certs {
		id := holder{c.Identifier, c.Environment}
		if c.State != StateCurrent || !used[id] || c.X509 == nil {
			continue
		}
		if left := c.X509.NotAfter.Sub(g.now()); left < warnFrom {
			g.Metrics.DaysLeft.Set(math.Floor(left.Hours()/24), id.name, id.environment)
			measured[id] = true
		}
	}
	for id := range g.measured {
		if !measured[id] {
			g.Metrics.DaysLeft.Delete(id.name, id.environment)
		}
	}
	g.measured = measured
}

// holder is who a certificate is of: an AS2 identifier of an environment.
type holder struct{ name, environment string }

// takeReceived scans the inbox when something is in it: an idle gateway costs the database nothing.
func (g *Gateway) takeReceived(ctx context.Context) {
	g.mu.RLock()
	loaded := g.rendered != nil
	g.mu.RUnlock()
	if !loaded || !g.Inbox.Any() {
		return
	}
	err := lease.Hold(ctx, g.Leases, inboxLease, g.Owner, time.Minute, func(ctx context.Context, _ *lease.Held) error {
		_, err := g.Inbox.Scan(ctx, g.Endpoint)
		return err
	})
	if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
		obs.LogError(ctx, g.Log, "the files of the AS2 gateway could not be taken", err)
	}
}

func loop(ctx context.Context, every time.Duration, do func()) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		do()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
