package as2

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/jobs"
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
	// With another token for the relay: the one before is gone with the folder.
	token := g.Token()
	if err := g.Refresh(t.Context()); err != nil || current() == "" || current() == first || g.Token() == token || len(token) != 32 {
		t.Errorf("after a restart: %v, current %q, token %q", err, current(), g.Token())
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
	if strings.Contains(registry.Render(), "libredi_as2_endpoint_ready{") {
		t.Errorf("a disabled endpoint is said not to be ready, which alerts:\n%s", registry.Render())
	}
	if _, ok := g.Endpoint("12"); !ok {
		t.Error("the files received for a disabled endpoint would stay for ever")
	}
}

// brokenSource leads to a bug when it is read.
type brokenSource struct{ *fakeSource }

func (brokenSource) Load(context.Context) (Configuration, error) { panic("a bug") }

func TestABugInTheConfigurationLeavesTheOneBefore(t *testing.T) {
	g, source, _, _ := newGateway(t)
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	source.c.Revision, g.Source = "2", brokenSource{source}
	var bug *obs.PanicError
	if err := g.Refresh(t.Context()); !errors.As(err, &bug) {
		t.Errorf("%v, want the bug", err)
	}
	if _, ok := g.Find("test", "acme-as2"); !ok {
		t.Error("the endpoints are forgotten")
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
	// Nor removed: the other one may be writing a version that was there before.
	old := filepath.Join(g.Folders.Config, "0123456789abcdef")
	for _, name := range []string{filepath.Join(old, "partnerships.xml"), filepath.Join(g.Folders.Config, "current")} {
		writeFile(t, name, []byte("x"))
		age(t, name, testNow.Add(-time.Hour))
	}
	age(t, old, testNow.Add(-time.Hour))
	hold := func(owner string) {
		t.Helper()
		err := lease.Hold(t.Context(), g.Leases, configLease, owner, time.Minute, func(ctx context.Context, _ *lease.Held) error {
			return g.Refresh(ctx)
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	hold("r2")
	if !exists(old) {
		t.Error("removed while another replica holds the lease")
	}
	if _, ok := g.Find("test", "acme-as2"); !ok {
		t.Error("the replica that does not write cannot send")
	}
}

// A configuration that changes all the time, a script gone wrong for instance: each version holds the
// private keys, in a folder in memory that is small.
func TestAConfigurationThatKeepsChangingLeavesFewVersions(t *testing.T) {
	g, source, _, _ := newGateway(t)
	now := time.Now()
	g.Now = func() time.Time { return now }
	most, last := 0, ""
	for n := range 60 { // ten minutes, a change every ten seconds
		last = fmt.Sprintf("application/x-%d", n)
		source.c.Revision = strconv.Itoa(n)
		source.c.Endpoints[0].Settings.ContentType = last
		before, _ := readSmall(filepath.Join(g.Folders.Config, "current"))
		if err := g.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		// The files get the time of the test, as the clock of the folder would give.
		if after, _ := readSmall(filepath.Join(g.Folders.Config, "current")); !bytes.Equal(before, after) {
			age(t, filepath.Join(g.Folders.Config, strings.TrimSpace(string(after))), now)
			age(t, filepath.Join(g.Folders.Config, "current"), now)
		}
		versions := 0
		for _, name := range listed(t, g.Folders.Config) {
			if name != "current" && name != tokenFile {
				versions++
			}
		}
		most = max(most, versions)
		now = now.Add(10 * time.Second)
	}
	if most > 8 {
		t.Errorf("%d versions at once", most)
	}
	// The last one is given in the end.
	now = now.Add(time.Minute)
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	current, _ := readSmall(filepath.Join(g.Folders.Config, "current"))
	text, err := os.ReadFile(filepath.Join(g.Folders.Config, strings.TrimSpace(string(current)), "partnerships.xml"))
	if err != nil || !bytes.Contains(text, []byte(last)) {
		t.Errorf("the last change is not given: %v", err)
	}
}

// What the alert of a certificate that expires reads (#169).
func TestTheDaysLeftOfTheCertificatesInUse(t *testing.T) {
	g, source, _, registry := newGateway(t)
	days := func() map[string]string {
		got := map[string]string{}
		for line := range strings.Lines(registry.Render()) {
			if rest, ok := strings.CutPrefix(line, "libredi_as2_certificate_days_left{"); ok {
				labels, value, _ := strings.Cut(strings.TrimSpace(rest), "} ")
				got[labels] = value
			}
		}
		return got
	}
	theirs := `as2_id="ACME",environment="test"`
	soon := held(t, 1, "test", "ACME", StateCurrent, false)
	soon.X509 = certificate(t, 1, "ACME", testNow.Add(-time.Hour), testNow.Add(29*24*time.Hour+time.Hour))
	next := held(t, 2, "test", "ACME", StateNext, false)
	idle := held(t, 2, "test", "NOBODY", StateCurrent, false)
	source.c.Certificates = []Certificate{source.c.Certificates[0], soon, next, idle}
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	g.measure()
	// The next one does not silence the alert: the one that ends is in use until somebody exchanges
	// them. Ours has six months, and an identifier nobody uses warns nobody.
	if got := days(); len(got) != 1 || got[theirs] != "29" {
		t.Errorf("days left: %v", got)
	}
	// Exchanged: the new one has months.
	soon.State, next.State = StatePrevious, StateCurrent
	source.c.Revision, source.c.Certificates = "2", []Certificate{source.c.Certificates[0], soon, next}
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	g.measure()
	if got := days(); len(got) != 0 {
		t.Errorf("after the exchange: %v", got)
	}
	// Expired, then without an endpoint: it warned, and warns nobody any more.
	g.Now = func() time.Time { return testNow.AddDate(0, 6, 2) }
	g.measure()
	if got := days(); got[theirs] != "-2" {
		t.Errorf("expired: %v", got)
	}
	source.c.Revision, source.c.Endpoints[0].Active = "3", false
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	g.measure()
	if got := days(); len(got) != 0 {
		t.Errorf("without an endpoint: %v", got)
	}
}

// The gateway has the message, and the partner perhaps: the delivery goes on to its end.
func TestADeliveryOutlivesItsEndpoint(t *testing.T) {
	g, source, _, _ := newGateway(t)
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	e, _ := g.Find("test", "acme-as2")
	d := Delivery{Key: testKey, FileName: "a.edi", Open: func(context.Context) (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader("UNA")), nil
	}}
	if _, ok := g.UnderWay("test", "acme-as2", testKey); ok {
		t.Error("under way before it was handed over")
	}
	if _, err := g.Deliver(t.Context(), e, d); !errors.Is(err, jobs.ErrBusy) {
		t.Fatal(err)
	}
	// Switched off, and without the partner's certificate.
	source.c.Revision, source.c.Endpoints[0].Active, source.c.Certificates = "2", false, source.c.Certificates[:1]
	if err := g.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(g.Folders.outbox("12"), testKey[:32]+"|a.edi")); err != nil {
		t.Fatal(err)
	}
	writeJSON(t, g.Folders.outcome(testKey[:32]), map[string]any{"outcome": "delivered", "step": "msg_sent_mdn_received_ok",
		"at": time.Now(), "messageId": "<1@libredi>", "disposition": "processed", "mic": "x, sha-256"})
	e, ok := g.UnderWay("test", "acme-as2", testKey)
	if !ok || !g.Known("test", "acme-as2") || g.Known("production", "acme-as2") {
		t.Fatal("the delivery is forgotten with its endpoint")
	}
	if receipt, err := g.Deliver(t.Context(), e, d); err != nil || receipt == nil {
		t.Errorf("%+v, %v; want the partner's receipt", receipt, err)
	}
	other := d
	other.Key = strings.Repeat("ab", 32)
	if _, err := g.Deliver(t.Context(), e, other); !errors.Is(err, ErrNotReady) {
		t.Errorf("a new delivery of an endpoint without a certificate: %v", err)
	}
}
