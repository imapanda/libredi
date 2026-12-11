package certcheck

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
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
	// Expiry, when set, receives the days left of each certificate, by endpoint and
	// environment: two endpoints may share a name in two environments.
	Expiry *obs.Metric

	mu   sync.Mutex
	sent map[string]bool
}

// CheckOnce probes every target under the lease "certcheck", so one replica checks at a
// time. A target that cannot be reached is logged, not alerted: its polls already fail.
func (c *Checker) CheckOnce(ctx context.Context) error {
	return lease.Hold(ctx, c.Leases, "certcheck", c.Owner, time.Minute, func(ctx context.Context, _ *lease.Held) error {
		var errs []error
		for _, t := range c.Targets {
			if err := c.check(ctx, t); err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", t.Endpoint, err))
			}
		}
		return errors.Join(errs...)
	})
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
	days := int(f.NotAfter.Sub(now).Hours() / 24)
	if c.Expiry != nil {
		env := t.Environment
		if env == "" {
			env = c.Environment
		}
		c.Expiry.Set(float64(days), t.Endpoint, env)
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
	c.mu.Unlock()
	if already {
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
	c.sent[e.ID] = true
	c.mu.Unlock()
	return nil
}

// Run checks every interval until ctx is done.
func (c *Checker) Run(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if err := c.CheckOnce(ctx); err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			obs.LogError(ctx, c.Log, "certificate check failed", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
