package certcheck

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	"github.com/emersion/go-smtp"
	ftpserver "github.com/fclairamb/ftpserverlib"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/spf13/afero"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// pki is a CA and a server certificate for 127.0.0.1 valid from notBefore to notAfter.
func pki(t *testing.T, notBefore, notAfter time.Time) (*tls.Config, *x509.CertPool) {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test CA"}, IsCA: true,
		BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-48 * time.Hour), NotAfter: time.Now().Add(365 * 24 * time.Hour)}
	caDER, err := x509.CreateCertificate(rand.Reader, caTpl, caTpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	ca, _ := x509.ParseCertificate(caDER)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "127.0.0.1"},
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: notBefore, NotAfter: notAfter,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tpl, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der, caDER}, PrivateKey: key}}, MinVersion: tls.VersionTLS12}, pool
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln
}

// tlsServer completes TLS handshakes and closes.
func tlsServer(t *testing.T, cfg *tls.Config) string {
	ln := tls.NewListener(listen(t), cfg)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.(*tls.Conn).Handshake()
			_ = c.Close()
		}
	}()
	return ln.Addr().String()
}

type recorder struct {
	mu     sync.Mutex
	events []Event
}

func (r *recorder) Emit(_ context.Context, e Event) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, e)
	return nil
}

func (r *recorder) kinds() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var k []string
	for _, e := range r.events {
		k = append(k, e.Kind)
	}
	return k
}

func checker(targets []Target, rec *recorder, now func() time.Time) *Checker {
	return &Checker{Targets: targets, Alerts: rec, Environment: "test", ConsoleURL: "https://libredi.example.com", Leases: &lease.Memory{}, Owner: "r1",
		Log: quiet, Now: now, Timeout: 5 * time.Second}
}

// Two deployments on one database, one per environment, each check their own endpoints, at the same
// moment too; the replicas of one do it one at a time (#910).
func TestEachDeploymentChecksItsEndpoints(t *testing.T) {
	leases := &lease.Memory{}
	deployment := func(owner string, environments ...string) *Checker {
		c := checker(nil, &recorder{}, time.Now)
		c.Leases, c.Owner = leases, owner
		for _, environment := range environments {
			c.Targets = append(c.Targets, Target{Endpoint: "none", Environment: environment, Protocol: ProtoTLS, Addr: "127.0.0.1:1"})
		}
		return c
	}
	first := deployment("r1", "production")
	err := lease.Hold(t.Context(), leases, first.leaseKey(), "r1", time.Minute, func(ctx context.Context, _ *lease.Held) error {
		if err := deployment("r2", "production", "production").CheckOnce(ctx); !errors.Is(err, lease.ErrHeld) {
			t.Errorf("another replica while one checks: %v", err)
		}
		if err := deployment("r3", "test").CheckOnce(ctx); err != nil {
			t.Errorf("the deployment of test while production's checks: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if a, b := deployment("r1", "test", "production").leaseKey(), deployment("r2", "production", "test", "test").leaseKey(); a != b {
		t.Errorf("the replicas of one deployment use %q and %q", a, b)
	}
}

func TestExpiringCertificateAlertsOncePerThreshold(t *testing.T) {
	cfg, pool := pki(t, time.Now().Add(-time.Hour), time.Now().Add(5*24*time.Hour+time.Hour))
	addr := tlsServer(t, cfg)
	now := time.Now()
	rec := &recorder{}
	c := checker([]Target{{Endpoint: "erp-webhook", Protocol: ProtoTLS, Addr: addr, RootCAs: pool}}, rec, func() time.Time { return now })
	for range 2 {
		if err := c.CheckOnce(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(rec.events) != 1 || rec.events[0].Kind != KindCertificateExpiring || *rec.events[0].DaysLeft != 5 ||
		rec.events[0].Type != "libredi.alert" || len(rec.events[0].ID) != 64 {
		t.Fatalf("events %+v", rec.events)
	}
	now = now.Add(5 * 24 * time.Hour) // the clock of the checker moves to the last day
	if err := c.CheckOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(rec.events) != 2 || *rec.events[1].DaysLeft != 0 || rec.events[1].ID == rec.events[0].ID {
		t.Fatalf("events %+v", rec.events)
	}
}

func TestExpiredAndUntrustedCertificates(t *testing.T) {
	expired, pool := pki(t, time.Now().Add(-48*time.Hour), time.Now().Add(-time.Hour))
	good, _ := pki(t, time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour))
	rec := &recorder{}
	c := checker([]Target{
		{Endpoint: "old", Protocol: ProtoTLS, Addr: tlsServer(t, expired), RootCAs: pool},
		{Endpoint: "unknown-ca", Protocol: ProtoTLS, Addr: tlsServer(t, good), RootCAs: pool}, // signed by another CA
	}, rec, time.Now)
	for range 2 {
		if err := c.CheckOnce(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if k := rec.kinds(); len(k) != 2 || k[0] != KindCertificateExpired || k[1] != KindCertificateUntrusted {
		t.Fatalf("kinds %v", k)
	}
	if rec.events[1].Summary != "Test: the certificate of endpoint unknown-ca is not trusted (unknown authority)." {
		t.Fatalf("summary %q", rec.events[1].Summary)
	}
}

type smtpBackend struct{}

func (smtpBackend) NewSession(*smtp.Conn) (smtp.Session, error) { return smtpSession{}, nil }

type smtpSession struct{}

func (smtpSession) Mail(string, *smtp.MailOptions) error { return errors.New("not here") }
func (smtpSession) Rcpt(string, *smtp.RcptOptions) error { return errors.New("not here") }
func (smtpSession) Data(io.Reader) error                 { return errors.New("not here") }
func (smtpSession) Reset()                               {}
func (smtpSession) Logout() error                        { return nil }

type ftpDriver struct{ tls *tls.Config }

func (d ftpDriver) GetSettings() (*ftpserver.Settings, error) {
	return &ftpserver.Settings{ListenAddr: "127.0.0.1:0", TLSRequired: ftpserver.MandatoryEncryption}, nil
}
func (ftpDriver) ClientConnected(ftpserver.ClientContext) (string, error) { return "test", nil }
func (ftpDriver) ClientDisconnected(ftpserver.ClientContext)              {}
func (d ftpDriver) GetTLSConfig() (*tls.Config, error)                    { return d.tls, nil }
func (ftpDriver) AuthUser(ftpserver.ClientContext, string, string) (ftpserver.ClientDriver, error) {
	return afero.NewMemMapFs(), nil
}

// Each protocol that upgrades a plain connection is probed after its upgrade.
func TestStartTLSProtocols(t *testing.T) {
	cfg, pool := pki(t, time.Now().Add(-time.Hour), time.Now().Add(20*24*time.Hour))

	smtpSrv := smtp.NewServer(smtpBackend{})
	smtpSrv.Domain, smtpSrv.TLSConfig = "localhost", cfg
	smtpLn := listen(t)
	go func() { _ = smtpSrv.Serve(smtpLn) }()

	mem := imapmemserver.New()
	imapSrv := imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		},
		Caps: imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapStartTLS: {}}, TLSConfig: cfg,
	})
	imapLn := listen(t)
	go func() { _ = imapSrv.Serve(imapLn) }()

	ftpSrv := ftpserver.NewFtpServer(ftpDriver{tls: cfg})
	if err := ftpSrv.Listen(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = ftpSrv.Serve() }()
	t.Cleanup(func() { _ = ftpSrv.Stop() })

	for _, tg := range []Target{
		{Endpoint: "mail-out", Protocol: ProtoSMTPStartTLS, Addr: smtpLn.Addr().String(), RootCAs: pool},
		{Endpoint: "mail-in", Protocol: ProtoIMAPStartTLS, Addr: imapLn.Addr().String(), RootCAs: pool},
		{Endpoint: "ftps", Protocol: ProtoFTPExplicit, Addr: ftpSrv.Addr(), RootCAs: pool},
	} {
		f, err := Probe(t.Context(), tg, 5*time.Second)
		if err != nil || f.Invalid != nil || f.Expired || time.Until(f.NotAfter) < 19*24*time.Hour {
			t.Errorf("%s: %+v, %v", tg.Endpoint, f, err)
		}
	}
}

func TestChangedSSHHostKeyAlertsOnce(t *testing.T) {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(key)
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)
	ln := listen(t)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { _, _, _, _ = ssh.NewServerConn(c, cfg); _ = c.Close() }()
		}
	}()
	got := ssh.FingerprintSHA256(signer.PublicKey())
	rec := &recorder{}
	c := checker([]Target{
		{Endpoint: "same", Protocol: ProtoSSH, Addr: ln.Addr().String(), HostKeyFingerprint: got},
		{Endpoint: "rotated", Protocol: ProtoSSH, Addr: ln.Addr().String(), HostKeyFingerprint: "SHA256:previouskeypreviouskeypreviouskeypreviouske"},
	}, rec, time.Now)
	for range 2 {
		if err := c.CheckOnce(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(rec.events) != 1 || rec.events[0].Kind != KindHostKeyChanged || rec.events[0].EndpointID != "rotated" || rec.events[0].HostKeyFingerprint != got {
		t.Fatalf("events %+v", rec.events)
	}
}

func TestUnreachableEndpointsDoNotAlert(t *testing.T) {
	ln := listen(t)
	addr := ln.Addr().String()
	_ = ln.Close()
	rec := &recorder{}
	if err := checker([]Target{{Endpoint: "down", Protocol: ProtoTLS, Addr: addr}}, rec, time.Now).CheckOnce(t.Context()); err != nil || len(rec.events) != 0 {
		t.Fatalf("%v, %+v", err, rec.events)
	}
}

// Every kind of event validates against contracts/alerts/alert-event.schema.json.
func TestEventsMatchTheAlertSchema(t *testing.T) {
	c := jsonschema.NewCompiler()
	c.AssertFormat()
	path, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "contracts", "alerts", "alert-event.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	schema, err := c.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	expiring, _ := pki(t, time.Now().Add(-time.Hour), time.Now().Add(3*24*time.Hour))
	expired, pool := pki(t, time.Now().Add(-48*time.Hour), time.Now().Add(-time.Hour))
	other, _ := pki(t, time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour))
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(key)
	sshCfg := &ssh.ServerConfig{NoClientAuth: true}
	sshCfg.AddHostKey(signer)
	ln := listen(t)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { _, _, _, _ = ssh.NewServerConn(conn, sshCfg); _ = conn.Close() }()
		}
	}()
	rec := &recorder{}
	ch := checker([]Target{
		{Endpoint: "soon", Protocol: ProtoTLS, Addr: tlsServer(t, expiring), RootCAs: caOf(t, expiring)},
		{Endpoint: "old", Protocol: ProtoTLS, Addr: tlsServer(t, expired), RootCAs: pool},
		{Endpoint: "stranger", Protocol: ProtoTLS, Addr: tlsServer(t, other), RootCAs: pool},
		{Endpoint: "rotated", Protocol: ProtoSSH, Addr: ln.Addr().String(), HostKeyFingerprint: "SHA256:previouskeypreviouskeypreviouskeypreviouske"},
	}, rec, time.Now)
	if err := ch.CheckOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(rec.events) != 4 {
		t.Fatalf("events %+v", rec.events)
	}
	for _, e := range rec.events {
		raw, _ := json.Marshal(e)
		var v any
		_ = json.Unmarshal(raw, &v)
		if err := schema.Validate(v); err != nil {
			t.Errorf("%s does not match the schema: %v", raw, err)
		}
	}
}

// caOf returns the pool of the CA that signed cfg's certificate (its second certificate).
func caOf(t *testing.T, cfg *tls.Config) *x509.CertPool {
	t.Helper()
	ca, err := x509.ParseCertificate(cfg.Certificates[0].Certificate[1])
	if err != nil {
		t.Fatal(err)
	}
	p := x509.NewCertPool()
	p.AddCert(ca)
	return p
}

// A transfer refused for its host key checks that endpoint at once, and alerts; the gauge says
// it is refused, then fine once the pin is right. The same endpoint is not probed again within
// OnDemandInterval.
// A transfer refused for its identity makes the endpoint read as refused even when the check
// cannot reach it (the server went away since): only a check that finds it fine clears it.
func TestARefusedEndpointTheCheckCannotReachStaysRefused(t *testing.T) {
	ln := listen(t)
	addr := ln.Addr().String()
	_ = ln.Close() // nothing answers there
	now := time.Now()
	c := checker([]Target{
		{Endpoint: "gone", Protocol: ProtoSSH, Addr: addr, HostKeyFingerprint: "SHA256:pinnedpinnedpinnedpinnedpinnedpinnedpinnedpi"},
	}, &recorder{}, func() time.Time { return now })
	r := obs.NewRegistry()
	c.Untrusted = r.Gauge("libredi_connector_endpoint_untrusted", "refused", "endpoint", "environment")
	if err := c.CheckEndpoint(t.Context(), "test", "gone"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Render(), `libredi_connector_endpoint_untrusted{endpoint="gone",environment="test"} 1`) {
		t.Fatalf("a refused endpoint the check cannot reach:\n%s", r.Render())
	}
	c.mu.Lock()
	bad := c.bad["test/gone"]
	c.mu.Unlock()
	if !bad {
		t.Fatal("not checked again later: the recheck only looks at the endpoints refused")
	}
}

func TestARefusedTransferChecksItsEndpointAtOnce(t *testing.T) {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(key)
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)
	ln := listen(t)
	var probes atomic.Int32
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			probes.Add(1)
			go func() { _, _, _, _ = ssh.NewServerConn(c, cfg); _ = c.Close() }()
		}
	}()
	rec := &recorder{}
	now := time.Now()
	c := checker([]Target{
		{Endpoint: "rotated", Protocol: ProtoSSH, Addr: ln.Addr().String(), HostKeyFingerprint: "SHA256:previouskeypreviouskeypreviouskeypreviouske"},
	}, rec, func() time.Time { return now })
	r := obs.NewRegistry()
	c.Untrusted = r.Gauge("libredi_connector_endpoint_untrusted", "refused", "endpoint", "environment")
	if err := c.CheckEndpoint(t.Context(), "test", "rotated"); err != nil {
		t.Fatal(err)
	}
	if len(rec.events) != 1 || rec.events[0].Kind != KindHostKeyChanged ||
		!strings.Contains(r.Render(), `libredi_connector_endpoint_untrusted{endpoint="rotated",environment="test"} 1`) {
		t.Fatalf("events %+v\n%s", rec.events, r.Render())
	}
	if err := c.CheckEndpoint(t.Context(), "test", "rotated"); err != nil || probes.Load() != 1 {
		t.Fatalf("checked again within a minute: %v, %d probes", err, probes.Load())
	}
	if err := c.CheckEndpoint(t.Context(), "test", "unknown"); err != nil || probes.Load() != 1 {
		t.Fatalf("an unknown endpoint: %v, %d probes", err, probes.Load())
	}
	if err := c.CheckEndpoint(t.Context(), "production", "rotated"); err != nil || probes.Load() != 1 {
		t.Fatalf("the name in an environment that has no such endpoint: %v, %d probes", err, probes.Load())
	}
	c.Targets[0].HostKeyFingerprint = ssh.FingerprintSHA256(signer.PublicKey()) // the pin updated
	now = now.Add(OnDemandInterval)
	if err := c.CheckEndpoint(t.Context(), "test", "rotated"); err != nil || probes.Load() != 2 {
		t.Fatalf("a minute later: %v, %d probes", err, probes.Load())
	}
	if !strings.Contains(r.Render(), `libredi_connector_endpoint_untrusted{endpoint="rotated",environment="test"} 0`) {
		t.Fatalf("the gauge after the fix:\n%s", r.Render())
	}
}

// #437: two endpoints of one name in two environments each have their alert, which names its
// environment, and their own gauge of the days left.
func TestEndpointsOfOneNameInTwoEnvironmentsAlertApart(t *testing.T) {
	cfg, pool := pki(t, time.Now().Add(-time.Hour), time.Now().Add(5*24*time.Hour+time.Hour))
	addr := tlsServer(t, cfg)
	now := time.Now()
	rec := &recorder{}
	c := checker([]Target{
		{Endpoint: "erp-webhook", Protocol: ProtoTLS, Addr: addr, RootCAs: pool},
		{Endpoint: "erp-webhook", Environment: "production", Protocol: ProtoTLS, Addr: addr, RootCAs: pool},
	}, rec, func() time.Time { return now })
	reg := obs.NewRegistry()
	c.DaysLeft = reg.Gauge("libredi_connector_certificate_days_left", "days", "endpoint", "environment")
	if err := c.CheckOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(rec.events) != 2 || rec.events[0].ID == rec.events[1].ID {
		t.Fatalf("events %+v, want one alert per environment", rec.events)
	}
	envs := map[string]string{}
	for _, e := range rec.events {
		envs[e.Environment] = e.Summary
	}
	if !strings.HasPrefix(envs["test"], "Test: ") || !strings.HasPrefix(envs["production"], "Production: ") {
		t.Fatalf("summaries %v", envs)
	}
	text := reg.Render()
	for _, env := range []string{"test", "production"} {
		if !strings.Contains(text, `libredi_connector_certificate_days_left{endpoint="erp-webhook",environment="`+env+`"} 5`) {
			t.Fatalf("no gauge for %s:\n%s", env, text)
		}
	}
}

// What the alert on a certificate reads is the time it expires at: it stays right when no check
// reaches the server any more, where a number of days left would stay at its last value. A replica
// that finds another one checking forgets its own: the certificate may have been replaced since.
func TestTheExpiryOfACertificateOutlivesItsChecks(t *testing.T) {
	notAfter := time.Now().Add(5*24*time.Hour + time.Hour).Truncate(time.Second)
	cfg, pool := pki(t, time.Now().Add(-time.Hour), notAfter)
	target := Target{Endpoint: "erp-webhook", Protocol: ProtoTLS, Addr: tlsServer(t, cfg), RootCAs: pool}
	c := checker([]Target{target}, &recorder{}, time.Now)
	reg := obs.NewRegistry()
	c.Expiry = reg.Gauge("expiry_timestamp_seconds", "when", "endpoint", "environment")
	c.DaysLeft = reg.Gauge("days_left", "days", "endpoint", "environment")
	told := fmt.Sprintf(`expiry_timestamp_seconds{endpoint="erp-webhook",environment="test"} %s`,
		strconv.FormatFloat(float64(notAfter.Unix()), 'g', -1, 64))
	check := func(when, want string) {
		t.Helper()
		if text := reg.Render(); !strings.Contains(text, want) || want == "" && strings.Contains(text, "erp-webhook") {
			t.Fatalf("%s: want %q in\n%s", when, want, text)
		}
	}
	if err := c.CheckOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	check("checked", told)
	c.Targets[0].Addr = "127.0.0.1:1"
	if err := c.CheckOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	check("the server no longer answers", told)
	c.Targets[0].Addr = target.Addr
	if err := lease.Hold(t.Context(), c.Leases, c.leaseKey(), "r2", time.Minute, func(ctx context.Context, _ *lease.Held) error {
		return c.CheckOnce(ctx)
	}); !errors.Is(err, lease.ErrHeld) {
		t.Fatalf("another replica checks: %v", err)
	}
	check("another replica checks", "")
	// Once expired, the time is told too.
	c.Now = func() time.Time { return notAfter.Add(time.Hour) }
	if err := c.CheckOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	check("expired", told)
}
