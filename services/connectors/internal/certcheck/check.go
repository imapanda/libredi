package certcheck

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// Alert kinds. They extend the kinds of contracts/alerts/alert-event.schema.json, which
// are about messages, with endpoint incidents.
const (
	KindCertificateExpiring  = "certificate-expiring"
	KindCertificateExpired   = "certificate-expired"
	KindCertificateUntrusted = "certificate-untrusted"
	KindHostKeyChanged       = "host-key-changed"
)

// Event is an endpoint alert, in the envelope of contracts/alerts (type, version, a stable
// id, kind, environment, since, summary) with the endpoint instead of a message.
type Event struct {
	Type        string     `json:"type"` // libredi.alert
	Version     int        `json:"version"`
	ID          string     `json:"id"` // the same for every attempt to send one incident
	Kind        string     `json:"kind"`
	Environment string     `json:"environment,omitempty"`
	EndpointID  string     `json:"endpointId"`
	Since       time.Time  `json:"since"`
	Link        string     `json:"link"` // the endpoint in the console
	NotAfter    *time.Time `json:"notAfter,omitempty"`
	DaysLeft    *int       `json:"daysLeft,omitempty"`
	// HostKeyFingerprint is the SSH key presented, for host-key-changed.
	HostKeyFingerprint string `json:"hostKeyFingerprint,omitempty"`
	Summary            string `json:"summary"`
}

// Alerts sends endpoint alerts.
type Alerts interface {
	Emit(ctx context.Context, e Event) error
}

// LogAlerts writes each alert as an error log line, until the alerts of the platform take
// endpoint incidents (#281).
type LogAlerts struct{ Log *slog.Logger }

// Emit implements Alerts.
func (l LogAlerts) Emit(_ context.Context, e Event) error {
	fields := []any{"alertId", e.ID, "kind", e.Kind, "endpoint", e.EndpointID}
	if e.DaysLeft != nil {
		fields = append(fields, "daysLeft", *e.DaysLeft)
	}
	if e.HostKeyFingerprint != "" {
		fields = append(fields, "hostKeyFingerprint", e.HostKeyFingerprint)
	}
	l.Log.Error(e.Summary, fields...)
	return nil
}

// DefaultThresholds are the days before expiry at which a certificate alerts: 30, 7, 1.
var DefaultThresholds = []int{30, 7, 1}

// Checker checks every target and alerts once per incident: once per certificate and
// threshold, once per expired or invalid certificate, once per host key presented that
// is not the pinned one.
type Checker struct {
	Targets     []Target
	Alerts      Alerts
	Environment string // test or production
	ConsoleURL  string // the console, for the link of each alert
	Thresholds  []int  // DefaultThresholds when nil
	Timeout     time.Duration
	Leases      lease.Leaser
	Owner       string
	Log         *slog.Logger
	Now         func() time.Time
	// Expiry and DaysLeft, when set, receive the time each certificate expires at, and the days left
	// at the check, by endpoint and environment: two endpoints may share a name in two environments.
	// An alert reads the time, which stays right when no check reaches the endpoint any more.
	Expiry, DaysLeft *obs.Metric
	// Untrusted, when set, is 1 for an endpoint whose host key or certificate is refused (not
	// the pinned key, not trusted, expired), 0 once it is checked again and fine; by endpoint
	// and environment, as Expiry.
	Untrusted *obs.Metric

	mu      sync.Mutex
	sent    map[string]bool
	checked map[string]time.Time // environment/endpoint -> last check asked by a refused transfer
	bad     map[string]bool      // environment/endpoint of those refused at their last check
	alerted map[string]time.Time // endpoint and kind -> last alert, for a key that keeps changing
}

const (
	// OnDemandInterval is how often a refused transfer may make an endpoint be checked again.
	OnDemandInterval = time.Minute
	// RecheckInterval is how often an endpoint refused at its last check is checked again, so
	// that its alert stops soon after the partner, or a person, fixed it.
	RecheckInterval = 10 * time.Minute
	// AlertInterval is how often one endpoint may alert of a new host key or an untrusted
	// certificate: a server presenting a new key at each connection does not flood the alerts.
	AlertInterval = time.Hour
	// mostSent bounds the incidents remembered as alerted.
	mostSent = 10000
)

// CheckEndpoint checks the endpoint named endpoint now, rather than at the next interval: a
// transfer to or from it was just refused for its host key or its certificate. It alerts at
// once, as a scheduled check would (once per incident). The refusal itself sets Untrusted, so
// the endpoint reads as refused even when the check cannot reach it; only a check that finds
// the identity fine clears it. It checks nothing for an endpoint it checked less than
// OnDemandInterval ago, and does nothing for one it does not know.
func (c *Checker) CheckEndpoint(ctx context.Context, environment, endpoint string) error {
	for _, t := range c.Targets {
		if t.Endpoint != endpoint || c.env(t) != environment {
			continue
		}
		c.untrusted(t, true)
		c.mu.Lock()
		if c.checked == nil {
			c.checked = map[string]time.Time{}
		}
		if last, ok := c.checked[c.key(t)]; ok && c.now().Sub(last) < OnDemandInterval {
			c.mu.Unlock()
			return nil
		}
		c.checked[c.key(t)] = c.now()
		c.mu.Unlock()
		return c.checkOne(ctx, t)
	}
	return nil
}

// env is the target's environment: the Checker's when it names none.
func (c *Checker) env(t Target) string { return cmp.Or(t.Environment, c.Environment) }

// key names a target: two endpoints may share a name in two environments.
func (c *Checker) key(t Target) string { return c.env(t) + "/" + t.Endpoint }

// checkOne checks one target under a lease of its own.
func (c *Checker) checkOne(ctx context.Context, t Target) error {
	return lease.Hold(ctx, c.Leases, "certcheck:"+c.key(t), c.Owner, time.Minute, func(ctx context.Context, _ *lease.Held) error {
		return c.guarded(ctx, t)
	})
}

// recheck checks again the endpoints refused at their last check.
func (c *Checker) recheck(ctx context.Context) {
	for _, t := range c.Targets {
		c.mu.Lock()
		bad := c.bad[c.key(t)]
		c.mu.Unlock()
		if bad {
			if err := c.checkOne(ctx, t); err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
				obs.LogError(ctx, c.Log, "certificate check failed", err, "endpoint", t.Endpoint)
			}
		}
	}
}

func (c *Checker) untrusted(t Target, refused bool) {
	c.mu.Lock()
	if c.bad == nil {
		c.bad = map[string]bool{}
	}
	c.bad[c.key(t)] = refused
	c.mu.Unlock()
	if c.Untrusted == nil {
		return
	}
	v := 0.0
	if refused {
		v = 1
	}
	c.Untrusted.Set(v, t.Endpoint, c.env(t))
}

// leaseKey names the lease of the check of every target. Two deployments that share a database, one per
// environment, check each its own endpoints: with one lease, the second to start could find it taken at
// every interval (#910).
func (c *Checker) leaseKey() string {
	var environments []string
	for _, t := range c.Targets {
		environments = append(environments, c.env(t))
	}
	slices.Sort(environments)
	return "certcheck:" + strings.Join(slices.Compact(environments), "+")
}

// CheckOnce probes every target under a lease, so one replica checks at a time. A target that cannot
// be reached is logged, not alerted: its polls already fail. The replica that finds the lease taken
// forgets what it read before: a certificate replaced since would go on being told by its old date.
func (c *Checker) CheckOnce(ctx context.Context) error {
	err := lease.Hold(ctx, c.Leases, c.leaseKey(), c.Owner, time.Minute, func(ctx context.Context, _ *lease.Held) error {
		var errs []error
		for _, t := range c.Targets {
			if err := c.guarded(ctx, t); err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", t.Endpoint, err))
			}
		}
		return errors.Join(errs...)
	})
	if errors.Is(err, lease.ErrHeld) {
		for _, m := range []*obs.Metric{c.Expiry, c.DaysLeft} {
			if m != nil {
				m.Forget()
			}
		}
	}
	return err
}

// guarded is check, a panic on what a server answers being the failure of its endpoint.
func (c *Checker) guarded(ctx context.Context, t Target) (err error) {
	defer obs.Recovered(&err)
	return c.check(ctx, t)
}

func (c *Checker) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *Checker) check(ctx context.Context, t Target) error {
	timeout := c.Timeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	f, err := Probe(ctx, t, timeout)
	if err != nil {
		obs.LogWarn(ctx, c.Log, "certificate check could not reach the endpoint", err, "endpoint", t.Endpoint)
		return nil
	}
	now := c.now()
	days := int(f.NotAfter.Sub(now).Hours() / 24)
	if t.Protocol != ProtoSSH && !f.NotAfter.IsZero() {
		if c.Expiry != nil {
			c.Expiry.Set(float64(f.NotAfter.Unix()), t.Endpoint, c.env(t))
		}
		if c.DaysLeft != nil {
			c.DaysLeft.Set(float64(days), t.Endpoint, c.env(t))
		}
	}
	c.untrusted(t, f.HostKeyChanged || f.Expired || (t.Protocol != ProtoSSH && f.Invalid != nil))
	switch {
	case t.Protocol == ProtoSSH:
		if f.HostKeyChanged {
			return c.emit(ctx, Event{Environment: t.Environment, Kind: KindHostKeyChanged, EndpointID: t.Endpoint, HostKeyFingerprint: f.HostKey,
				Summary: fmt.Sprintf("The SFTP server of endpoint %s presents a host key that is not the pinned one (%s): check with the partner before trusting it.", t.Endpoint, f.HostKey)},
				t.Endpoint, KindHostKeyChanged, f.HostKey)
		}
		return nil
	case f.Expired:
		return c.emit(ctx, Event{Environment: t.Environment, Kind: KindCertificateExpired, EndpointID: t.Endpoint, NotAfter: &f.NotAfter,
			Summary: fmt.Sprintf("The certificate of endpoint %s expired on %s.", t.Endpoint, f.NotAfter.UTC().Format(time.DateOnly))},
			t.Endpoint, KindCertificateExpired, f.Serial)
	case f.Invalid != nil:
		return c.emit(ctx, Event{Environment: t.Environment, Kind: KindCertificateUntrusted, EndpointID: t.Endpoint,
			Summary: fmt.Sprintf("The certificate of endpoint %s is not trusted (%s).", t.Endpoint, reason(f.Invalid))},
			t.Endpoint, KindCertificateUntrusted, f.Serial, reason(f.Invalid))
	}
	thresholds := c.Thresholds
	if thresholds == nil {
		thresholds = DefaultThresholds
	}
	// The smallest threshold crossed: a certificate found with 5 days left alerts for 7,
	// once, and again at 1.
	crossed := -1
	for _, th := range thresholds {
		if days <= th && (crossed == -1 || th < crossed) {
			crossed = th
		}
	}
	if crossed == -1 {
		return nil
	}
	return c.emit(ctx, Event{Environment: t.Environment, Kind: KindCertificateExpiring, EndpointID: t.Endpoint, NotAfter: &f.NotAfter, DaysLeft: &days,
		Summary: fmt.Sprintf("The certificate of endpoint %s expires in %d days, on %s.", t.Endpoint, days, f.NotAfter.UTC().Format(time.DateOnly))},
		t.Endpoint, KindCertificateExpiring, f.Serial, fmt.Sprint(crossed))
}

// reason says why a certificate is not trusted, without anything a server could choose.
func reason(err error) string {
	switch msg := err.Error(); {
	case strings.Contains(msg, "unknown authority"):
		return "unknown authority"
	case strings.Contains(msg, "valid for"), strings.Contains(msg, "doesn't contain any IP SANs"):
		return "name mismatch"
	case strings.Contains(msg, "not yet valid"):
		return "not yet valid"
	default:
		return "verification failed"
	}
}

// emit sends e once per incident, the incident being named by parts.
func (c *Checker) emit(ctx context.Context, e Event, parts ...string) error {
	if e.Environment == "" {
		e.Environment = c.Environment
	}
	// The environment is part of the id: two endpoints may share a name in two environments.
	sum := sha256.Sum256([]byte(strings.Join(append([]string{e.Environment}, parts...), "\x00")))
	e.ID = hex.EncodeToString(sum[:])
	c.mu.Lock()
	if c.sent == nil {
		c.sent = map[string]bool{}
	}
	already := c.sent[e.ID]
	churn := (e.Kind == KindHostKeyChanged || e.Kind == KindCertificateUntrusted) &&
		c.now().Sub(c.alerted[e.Environment+"\x00"+e.EndpointID+"\x00"+e.Kind]) < AlertInterval
	c.mu.Unlock()
	if already || churn {
		return nil
	}
	e.Type, e.Version, e.Since = "libredi.alert", 1, c.now().UTC()
	e.Link = strings.TrimSuffix(c.ConsoleURL, "/") + "/endpoints/" + url.PathEscape(e.EndpointID)
	if e.Environment != "" {
		e.Summary = strings.ToUpper(e.Environment[:1]) + e.Environment[1:] + ": " + strings.ToLower(e.Summary[:1]) + e.Summary[1:]
	}
	if err := c.Alerts.Emit(ctx, e); err != nil {
		return err
	}
	c.mu.Lock()
	if len(c.sent) >= mostSent {
		c.sent = map[string]bool{} // an incident may alert once more, rather than memory grow
	}
	c.sent[e.ID] = true
	if c.alerted == nil {
		c.alerted = map[string]time.Time{}
	}
	c.alerted[e.Environment+"\x00"+e.EndpointID+"\x00"+e.Kind] = c.now()
	c.mu.Unlock()
	return nil
}

// Run checks every interval until ctx is done, and the endpoints refused at their last check
// every RecheckInterval.
func (c *Checker) Run(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	recheck := time.NewTicker(min(RecheckInterval, interval))
	defer recheck.Stop()
	for {
		if err := c.CheckOnce(ctx); err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			obs.LogError(ctx, c.Log, "certificate check failed", err)
		}
		for waiting := true; waiting; {
			select {
			case <-ctx.Done():
				return
			case <-recheck.C:
				c.recheck(ctx)
			case <-ticker.C:
				waiting = false
			}
		}
	}
}
