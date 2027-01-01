package as2

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// fakeSource is a database the test changes.
type fakeSource struct {
	c     Configuration
	err   error
	loads int
}

func (s *fakeSource) Revision(context.Context) (string, error) { return s.c.Revision, s.err }
func (s *fakeSource) Load(context.Context) (Configuration, error) {
	s.loads++
	return s.c, s.err
}

func newGateway(t *testing.T) (*Gateway, *fakeSource, *bytes.Buffer, *obs.Registry) {
	t.Helper()
	source := &fakeSource{c: Configuration{Revision: "1", Endpoints: []Endpoint{testEndpoint()}, Certificates: []Certificate{
		held(t, 0, "test", "LIBREDI", StateCurrent, true), held(t, 1, "test", "ACME", StateCurrent, false)}}}
	log, registry := &bytes.Buffer{}, obs.NewRegistry()
	f := folders(t)
	return &Gateway{Source: source, Folders: f, Addresses: testAddresses, Leases: &lease.Memory{}, Owner: "r1", Outbox: Outbox{Folders: f},
		Log: slog.New(slog.NewTextHandler(log, nil)), Metrics: NewMetrics(registry), Now: func() time.Time { return testNow }}, source, log, registry
}

func TestTheGatewayFollowsTheDatabase(t *testing.T) {
	g, source, log, registry := newGateway(t)
	current := func() string {
		b, _ := readSmall(filepath.Join(g.Folders.Config, "current"))
		return strings.TrimSpace(string(b))
	}
	for range 3 {
		if err := g.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	first := current()
	if source.loads != 1 || first == "" {
		t.Fatalf("loaded %d times for one revision, current %q", source.loads, first)
	}
	if e, ok := g.Find("test", "acme-as2"); !ok || e.ID != "12" || !g.Serves("test") || g.Serves("production") {
		t.Errorf("found %+v, %v", e, ok)
	}
	if _, ok := g.Find("production", "acme-as2"); ok {
		t.Error("an endpoint of test is found in production")
	}
	if !strings.Contains(registry.Render(), `libredi_as2_endpoint_ready{endpoint="acme-as2",environment="test"} 1`) {
		t.Errorf("metrics:\n%s", registry.Render())
	}

	// The database goes away: what was loaded stays, and the folder is written again if it was lost
	// (the machine restarted: it is in memory).
	source.err = errors.New("connection refused")
	if err := g.Refresh(t.Context()); err == nil {
		t.Error("nothing is said of a database that does not answer")
	}
	if _, ok := g.Find("test", "acme-as2"); !ok {
		t.Error("the endpoints are forgotten when the database does not answer")
	}
	source.err = nil
	g.Folders.Config = filepath.Join(t.TempDir(), "after-a-restart")
	if err := g.Refresh(t.Context()); err != nil || current() != first || source.loads != 1 {
		t.Errorf("after a restart: %v, current %q, %d loads", err, current(), source.loads)
	}

	// The partner's certificate goes: the endpoint cannot send, and says why, once.
	source.c.Revision, source.c.Certificates = "2", source.c.Certificates[:1]
	for range 2 {
		if err := g.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	e, _ := g.Find("test", "acme-as2")
	_, err := g.Deliver(t.Context(), e, Delivery{Key: testKey, FileName: "a.edi", Open: func(context.Context) (io.ReadCloser, error) {
		t.Error("the file is read")
		return nil, errors.New("no")
	}})
	if !errors.Is(err, ErrNotReady) || !strings.Contains(err.Error(), ProblemPartnerCertificate) {
		t.Errorf("error %v", err)
	}
	if n := strings.Count(log.String(), ProblemPartnerCertificate); n != 1 {
		t.Errorf("said %d times:\n%s", n, log)
	}
	if !strings.Contains(registry.Render(), `libredi_as2_endpoint_ready{endpoint="acme-as2",environment="test"} 0`) {
		t.Errorf("metrics:\n%s", registry.Render())
	}

	// Time alone changes it too: loaded again after a while, for the certificates that expire.
	loads := source.loads
	g.Now = func() time.Time { return testNow.Add(reloadEvery + time.Minute) }
	if err := g.Refresh(t.Context()); err != nil || source.loads != loads+1 {
		t.Errorf("%d loads, %v", source.loads-loads, err)
	}

	// Disabled: no destination any more, still known for what the gateway had received.
	source.c.Revision, source.c.Endpoints[0].Active = "3", false
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, ok := g.Find("test", "acme-as2"); ok || g.Serves("test") {
		t.Error("a disabled endpoint still sends")
	}
	if _, ok := g.Endpoint("12"); !ok {
		t.Error("the files received for a disabled endpoint would stay for ever")
	}
}

func TestOneReplicaWritesAtATime(t *testing.T) {
	g, _, _, _ := newGateway(t)
	err := lease.Hold(t.Context(), g.Leases, configLease, "r2", time.Minute, func(ctx context.Context, _ *lease.Held) error {
		return g.Refresh(ctx)
	})
	if err != nil {
		t.Fatal(err)
	}
	if exists(filepath.Join(g.Folders.Config, "current")) {
		t.Error("written while another replica holds the lease")
	}
	if _, ok := g.Find("test", "acme-as2"); !ok {
		t.Error("the replica that does not write cannot send")
	}
}
