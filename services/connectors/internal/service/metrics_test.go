package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// value is the value of a series of the registry's text, and whether it is there.
func value(t *testing.T, r *obs.Registry, series string) (float64, bool) {
	t.Helper()
	for line := range strings.Lines(r.Render()) {
		if rest, ok := strings.CutPrefix(line, series+" "); ok {
			var v float64
			if _, err := fmt.Sscan(rest, &v); err != nil {
				t.Fatalf("%s: %v", line, err)
			}
			return v, true
		}
	}
	return 0, false
}

func run(t *testing.T, svc *Service) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
}

var silent = slog.New(slog.NewTextHandler(io.Discard, nil))

// The series of an endpoint exist from the start, at zero, each with the environment of the
// endpoint, as a name may be used in both (#650): an alert sees the first error, and says whose.
func TestTheMetricsOfAnEndpointSayItsEnvironmentAndStartAtZero(t *testing.T) {
	root := t.TempDir()
	in := map[string]string{"test": filepath.Join(root, "test"), "production": filepath.Join(root, "production")}
	for _, d := range in {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	var refuse atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if status := refuse.Load(); status != 0 {
			w.WriteHeader(int(status))
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"id":"msg-1"}`)
	}))
	defer api.Close()
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusBadGateway) }))
	defer down.Close()
	poll := &PollConfig{Interval: Duration(20 * time.Millisecond)}
	cfg := &Config{
		ReplicaID: "one", ArchiveDir: filepath.Join(root, "archive"), Deliver: &DeliverConfig{},
		Intake: &IntakeConfig{URL: api.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
		Endpoints: []Endpoint{
			{Name: "erp-out", Kind: KindFolder, Folder: &dropfolder.Config{Dir: in["test"]}, Poll: poll},
			{Name: "erp-out", Environment: "production", Kind: KindFolder, Folder: &dropfolder.Config{Dir: in["production"]}, Poll: poll},
			{Name: "erp-hook", Kind: KindWebhook, Webhook: &webhook.Config{URL: down.URL, AllowHTTP: true, Secret: secret.Ref{Env: "T"}}},
		},
	}
	for _, e := range cfg.Endpoints { // not cfg.Validate: a scan every 20 ms is for a test only
		if e.Folder != nil {
			if err := e.Folder.Validate(); err != nil {
				t.Fatal(err)
			}
		}
	}
	registry, queue := obs.NewRegistry(), &jobs.Memory{}
	svc, err := New(t.Context(), cfg, func(string) string { return "secret-of-the-test" }, silent, Options{Queue: queue, Metrics: registry})
	if err != nil {
		t.Fatal(err)
	}
	test, production := `{endpoint="erp-out",environment="test"`, `{endpoint="erp-out",environment="production"`
	for _, series := range []string{
		"libredi_connector_files_received_total" + test + "}", "libredi_connector_files_received_total" + production + "}",
		"libredi_connector_poll_errors_total" + test + "}", "libredi_connector_files_too_large_total" + production + "}",
		"libredi_connector_files_quarantined_total" + test + `,code="REFUSED"}`,
		"libredi_connector_files_quarantined_total" + test + `,code="FAILED"}`,
		"libredi_connector_endpoint_disabled" + production + "}",
		`libredi_connector_files_delivered_total{endpoint="erp-hook",environment="test"}`,
		`libredi_connector_delivery_errors_total{endpoint="erp-hook",environment="test"}`,
		"libredi_connector_intake_refusals_total" + test + "}", "libredi_connector_intake_refusals_total" + production + "}",
	} {
		if v, ok := value(t, registry, series); !ok || v != 0 {
			t.Errorf("%s = %v, %v at the start; want 0", series, v, ok)
		}
	}
	polled := "libredi_connector_last_poll_timestamp_seconds" + test + "}"
	if v, ok := value(t, registry, polled); !ok || v < float64(time.Now().Add(-time.Minute).Unix()) {
		t.Errorf("%s = %v, %v; want the time of the start", polled, v, ok)
	}
	if v, _ := value(t, registry, "libredi_connector_poll_interval_seconds"+test+"}"); v != 0.02 {
		t.Errorf("interval %v, want 0.02", v)
	}

	run(t, svc)
	if err := os.WriteFile(filepath.Join(in["production"], "order.csv"), []byte("a;b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	received := func(series string) func() bool {
		return func() bool { v, _ := value(t, registry, series); return v == 1 }
	}
	eventually(t, "the file of production", received("libredi_connector_files_received_total"+production+"}"))
	if v, _ := value(t, registry, "libredi_connector_files_received_total"+test+"}"); v != 0 {
		t.Errorf("the file of production counts in test: %v", v)
	}

	// The token refused: the endpoint of the file, in its environment.
	refuse.Store(http.StatusUnauthorized)
	if err := os.WriteFile(filepath.Join(in["test"], "invoice.csv"), []byte("c;d\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	refused := "libredi_connector_intake_refusals_total"
	eventually(t, "the refused token", func() bool { v, _ := value(t, registry, refused+test+"}"); return v >= 1 })
	if v, _ := value(t, registry, refused+production+"}"); v != 0 {
		t.Error("the refusal counts in the other environment")
	}
	eventually(t, "the error of the scan", func() bool {
		v, _ := value(t, registry, "libredi_connector_poll_errors_total"+test+"}")
		return v >= 1
	})
	refuse.Store(0)
	eventually(t, "the file taken in the end", received("libredi_connector_files_received_total"+test+"}"))

	// A destination that fails: each attempt counts, under the endpoint.
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	job := envelope(t, "11111111-1111-4111-8111-111111111111",
		map[string]any{"endpoint": "erp-hook", "fileName": "orders.edi", "archiveSha256": string(ref)})
	if _, err := queue.Send(t.Context(), DefaultQueue, json.RawMessage(job), 0); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the failed delivery", func() bool {
		v, _ := value(t, registry, `libredi_connector_delivery_errors_total{endpoint="erp-hook",environment="test"}`)
		return v >= 1
	})
}

// A poller that ends on an error only a person can fix leaves its endpoint off, and says so in the
// gauge that LibrediEndpointDisabled reads (#650).
func TestAnEndpointWhosePollingStopsIsDisabled(t *testing.T) {
	egress.SetDefault(egress.Policy{}) // refuses this machine: a permanent error, before any connection
	defer egress.Reset()
	cfg := &Config{
		ReplicaID: "one", ArchiveDir: t.TempDir(), CertificateCheck: &CertCheckConfig{Off: true},
		Intake: &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "T"}, Environment: "test"},
		Endpoints: []Endpoint{{Name: "partner", Kind: KindSFTP, Poll: &PollConfig{Interval: Duration(time.Hour), Dir: "/out"},
			SFTP: &remote.SFTPConfig{Host: "127.0.0.1", User: "libredi", Password: secret.Ref{Env: "T"},
				HostKeyFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}},
	}
	registry := obs.NewRegistry()
	svc, err := New(t.Context(), cfg, func(string) string { return "secret-of-the-test" }, silent, Options{Metrics: registry})
	if err != nil {
		t.Fatal(err)
	}
	disabled := `libredi_connector_endpoint_disabled{endpoint="partner",environment="test"}`
	if v, ok := value(t, registry, disabled); !ok || v != 0 {
		t.Fatalf("%s = %v, %v at the start", disabled, v, ok)
	}
	run(t, svc)
	eventually(t, "the endpoint off", func() bool { v, _ := value(t, registry, disabled); return v == 1 })
	if v, _ := value(t, registry, `libredi_connector_poll_errors_total{endpoint="partner",environment="test"}`); v != 1 {
		t.Errorf("%v poll errors, want 1", v)
	}
}

// Every endpoint of a large configuration has its series: 500 partners, in and out, in both
// environments, and no label set dropped.
func TestTheMetricsHoldEveryEndpointOfFiveHundredPartners(t *testing.T) {
	registry := obs.NewRegistry()
	const partners = 500
	s := &Service{metrics: newServiceMetrics(registry, 4*partners)}
	for i := range partners {
		for _, environment := range []string{"test", "production"} {
			in := s.endpoint(environment, fmt.Sprintf("partner-%d-in", i))
			in.source(time.Minute)
			in.mailbox()
			s.endpoint(environment, fmt.Sprintf("partner-%d-out", i)).destination()
			s.metrics.certDays.Set(90, fmt.Sprintf("partner-%d-in", i), environment)
			s.metrics.untrusted.Set(0, fmt.Sprintf("partner-%d-in", i), environment)
		}
	}
	out := registry.Render()
	if strings.Contains(out, "libredi_metric_series_dropped_total") {
		t.Error("label sets were dropped")
	}
	if n := strings.Count(out, "\nlibredi_connector_files_quarantined_total{"); n != 2*partners*len(quarantineCodes) {
		t.Errorf("%d series of files set aside, want %d", n, 2*partners*len(quarantineCodes))
	}
	t.Logf("%d series, %d KB for %d partners", strings.Count(out, "\n")-strings.Count(out, "\n#"), len(out)/1024, partners)
}

// The two times of an endpoint, and whether it is off, as its polls go (#650).
func TestThePollsOfAnEndpointMoveItsTimes(t *testing.T) {
	registry := obs.NewRegistry()
	now := time.Unix(1_900_000_000, 0)
	s := &Service{metrics: newServiceMetrics(registry, 1), now: func() time.Time { return now }}
	e := s.endpoint("production", "partner")
	labels := `{endpoint="partner",environment="production"}`
	check := func(when string, last, clean time.Time, disabled float64) {
		t.Helper()
		for series, want := range map[string]float64{
			"libredi_connector_last_poll_timestamp_seconds":       float64(last.Unix()),
			"libredi_connector_last_clean_poll_timestamp_seconds": float64(clean.Unix()),
			"libredi_connector_endpoint_disabled":                 disabled,
		} {
			if v, _ := value(t, registry, series+labels); v != want {
				t.Errorf("%s: %s is %v, want %v", when, series, v, want)
			}
		}
	}
	start := now
	e.source(time.Minute)
	check("at the start", start, start, 0)
	now = now.Add(time.Minute)
	e.polled(false)
	check("a poll with a file that fails", now, start, 0)
	failing := now
	now = now.Add(time.Minute)
	e.failed()
	e.off()
	check("the polling stops", failing, start, 1)
	now = now.Add(time.Hour)
	e.polled(true)
	check("the endpoint works again", now, now, 0)
}

// The sweeps of the SFTP gateway: one that reads no folder leaves its time where it was, so that
// LibrediSftpGatewayFailing fires; one that fails for a file moves it, but is not clean.
func TestTheSweepsOfTheGatewayMoveItsTimes(t *testing.T) {
	registry := obs.NewRegistry()
	m := newServiceMetrics(registry, 0)
	start := time.Unix(1_900_000_000, 0)
	check := func(when string, sweep, clean time.Time, left float64) {
		t.Helper()
		for series, want := range map[string]float64{
			"libredi_sftp_gateway_last_sweep_timestamp_seconds":       float64(sweep.Unix()),
			"libredi_sftp_gateway_last_clean_sweep_timestamp_seconds": float64(clean.Unix()),
			"libredi_sftp_gateway_files_left":                         left,
		} {
			if v, ok := value(t, registry, series); !ok || v != want {
				t.Errorf("%s: %s is %v, want %v", when, series, v, want)
			}
		}
	}
	m.gateway(5*time.Minute, start)
	check("at the start", start, start, 0)
	for _, outcome := range []string{"recorded", "rejected", "failed"} {
		if v, ok := value(t, registry, `libredi_sftp_gateway_swept_total{outcome="`+outcome+`"}`); !ok || v != 0 {
			t.Errorf("no series at zero for %s", outcome)
		}
	}
	failed := errors.New("a user's folder")
	second := start.Add(5 * time.Minute)
	m.sweep(sftpgateway.SweepReport{Failed: 1}, sftpgateway.Folders{Listed: 2, Left: 3}, failed, 3, second)
	check("a file fails", second, start, 3)
	m.sweep(sftpgateway.SweepReport{}, sftpgateway.Folders{}, failed, 3, second.Add(5*time.Minute))
	check("the gateway is down", second, start, 3)
	third := second.Add(10 * time.Minute)
	m.sweep(sftpgateway.SweepReport{Rejected: 1}, sftpgateway.Folders{Listed: 3}, nil, 3, third)
	check("it is back", third, third, 0)
	if v, _ := value(t, registry, `libredi_sftp_gateway_swept_total{outcome="rejected"}`); v != 1 {
		t.Errorf("%v rejected, want 1", v)
	}
	// Another replica sweeps from now on: what this one found would stay for good.
	m.sweep(sftpgateway.SweepReport{Unswept: 2}, sftpgateway.Folders{Listed: 1, Left: 2}, nil, 3, third)
	check("some users cannot be looked at", third, third, 2)
	if v, _ := value(t, registry, "libredi_sftp_gateway_unswept_users"); v != 2 {
		t.Errorf("%v users not looked at, want 2", v)
	}
	m.sweptElsewhere()
	check("another replica sweeps", third, third, 0)
	if v, _ := value(t, registry, "libredi_sftp_gateway_unswept_users"); v != 0 {
		t.Errorf("%v users not looked at, want none", v)
	}
	// Without a registry, nothing is counted, and nothing breaks.
	var none *serviceMetrics
	none.gateway(time.Minute, start)
	none.sweep(sftpgateway.SweepReport{}, sftpgateway.Folders{Listed: 1}, nil, 1, start)
	none.sweepFailed()
	none.sweptElsewhere()
}

// The reasons a refused mail is counted under are those that docs/connectors.md explains.
func TestTheReasonsOfARefusalAreThoseOfThePage(t *testing.T) {
	page, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "docs", "connectors.md"))
	if err != nil {
		t.Fatal(err)
	}
	_, table, _ := strings.Cut(string(page), "| Reason | The mail |")
	table, _, _ = strings.Cut(table, "\n\n")
	var explained []string
	for line := range strings.Lines(table) {
		cells := strings.Split(line, "|")
		if len(cells) < 2 {
			continue
		}
		for _, name := range regexp.MustCompile("`([a-z_]+)`").FindAllStringSubmatch(cells[1], -1) {
			explained = append(explained, name[1])
		}
	}
	slices.Sort(explained)
	counted := slices.Sorted(slices.Values(refusalReasons))
	if !slices.Equal(explained, counted) {
		t.Errorf("counted %v, explained %v", counted, explained)
	}
}
