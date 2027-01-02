package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
)

// Only a refusal of the file itself sends its mail to the error mailbox (#477); the others leave
// the mail for the next poll, and what each means is kept. The logs say which (review).
func TestMarkRefusedFile(t *testing.T) {
	for _, c := range []struct {
		err     error
		refused bool
	}{
		{&intake.StatusError{StatusCode: 413}, true},
		{fmt.Errorf("record: %w", &intake.StatusError{StatusCode: 413}), true},
		{intake.ErrEmptyFile, true},
		// The token's or the configuration's, not the file's (#648).
		{&intake.StatusError{StatusCode: 422}, false},
		{&intake.StatusError{StatusCode: 401}, false},
		{&intake.StatusError{StatusCode: 403}, false},
		{&intake.StatusError{StatusCode: 503}, false},
		{errors.New("connection refused"), false},
		{nil, false},
	} {
		classified := intake.Classify(c.err)
		got := markRefusedFile(classified)
		if c.err == nil {
			if got != nil {
				t.Errorf("no error became %v", got)
			}
			continue
		}
		if errors.Is(got, email.ErrRefused) != c.refused {
			t.Errorf("%v: refused %v, want %v", c.err, !c.refused, c.refused)
		}
		if retry.IsPermanent(got) != c.refused || !errors.Is(got, c.err) {
			t.Errorf("%v: became %v", c.err, got)
		}
		if said := intakeFailure(classified); strings.Contains(said, "stays for the next poll") == c.refused {
			t.Errorf("%v: the logs say %q", c.err, said)
		}
	}
}

// An administrator turns the endpoint off in the api for a while. Its files stay where they are and
// come in once it is on again; they are counted apart from the refusals, whose alert is critical,
// and the log warns without an error.
func TestFilesWaitWhileTheirEndpointIsTurnedOff(t *testing.T) {
	var off atomic.Bool
	var recorded, refusals atomic.Int32
	off.Store(true)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if off.Load() {
			refusals.Add(1)
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"type":"about:blank","title":"Conflict","status":409,"code":"ENDPOINT_DISABLED"}`))
			return
		}
		recorded.Add(1)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"msg-1"}`))
	}))
	defer api.Close()
	root := t.TempDir()
	src := filepath.Join(root, "erp-out")
	if err := os.MkdirAll(src, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "invoice.csv"), []byte("a;1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &Config{ReplicaID: "r1", ArchiveDir: filepath.Join(root, "archive"),
		Intake: &IntakeConfig{URL: api.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
		Endpoints: []Endpoint{{Name: "erp-out", Kind: KindFolder, Folder: &dropfolder.Config{Dir: src},
			Poll: &PollConfig{Interval: Duration(20 * time.Millisecond), MaxFailures: 2}}}}
	if err := cfg.Endpoints[0].Folder.Validate(); err != nil {
		t.Fatal(err)
	}
	registry := obs.NewRegistry()
	var logs bytes.Buffer
	svc, err := New(t.Context(), cfg, func(string) string { return "tok" }, slog.New(slog.NewJSONHandler(&logs, nil)), Options{Metrics: registry})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	eventually(t, "the refusals", func() bool { return refusals.Load() >= 4 })
	if _, err := os.Stat(filepath.Join(src, "invoice.csv")); err != nil {
		t.Errorf("the file did not wait: %v", err)
	}
	off.Store(false)
	eventually(t, "the file", func() bool { return recorded.Load() == 1 })
	cancel()
	<-done
	labels := `{endpoint="erp-out",environment="test"} `
	rendered := registry.Render()
	if !strings.Contains(rendered, "libredi_connector_intake_refusals_total"+labels+"0\n") {
		t.Errorf("counted as refusals of the connectors:\n%s", rendered)
	}
	if strings.Contains(rendered, "libredi_connector_intake_turned_off_total"+labels+"0\n") {
		t.Errorf("not counted as turned off:\n%s", rendered)
	}
	if !strings.Contains(rendered, "libredi_connector_poll_errors_total"+labels+"0\n") {
		t.Errorf("counted as polls that failed:\n%s", rendered)
	}
	if said := logs.String(); strings.Contains(said, `"level":"ERROR"`) || !strings.Contains(said, "INTAKE_TURNED_OFF") {
		t.Errorf("the logs say %s", said)
	}
}

// A poll, or a sweep of the gateway, that met nothing but what an administrator turned off went as it
// should: the alerts on the last clean one stay quiet, however long it lasts. With a failure beside
// it, it did not.
func TestAPollOfWhatIsTurnedOffIsClean(t *testing.T) {
	off := fmt.Errorf("invoice.csv: %w", &intake.StatusError{StatusCode: http.StatusConflict, Problem: "PARTNER_INACTIVE"})
	token := &intake.StatusError{StatusCode: http.StatusUnauthorized}
	start := time.Unix(1_900_000_000, 0)
	for name, c := range map[string]struct {
		err   error
		clean bool
	}{
		"turned off":               {off, true},
		"turned off, twice":        {errors.Join(off, off), true},
		"the token":                {token, false},
		"turned off and the token": {errors.Join(off, token), false},
		"turned off and another":   {errors.Join(fmt.Errorf("sweep: %w", errors.Join(errors.New("a folder"), off)), off), false},
		"another":                  {errors.New("a folder"), false},
	} {
		t.Run(name, func(t *testing.T) {
			registry := obs.NewRegistry()
			now := start
			svc := &Service{log: slog.New(slog.DiscardHandler), metrics: newServiceMetrics(registry, 1), now: func() time.Time { return now }}
			endpoint := svc.endpoint("test", "drop")
			endpoint.source(time.Minute)
			svc.metrics.gateway(time.Minute, now)
			now = start.Add(time.Hour)
			endpoint.stopped(t.Context(), "poll failed", c.err)
			svc.metrics.sweep(sftpgateway.SweepReport{Failed: 1}, sftpgateway.Folders{Listed: 1}, c.err, 1, now)
			last, failed := start, 1.0
			if c.clean {
				last, failed = now, 0
			}
			labels := `{endpoint="drop",environment="test"}`
			for series, want := range map[string]float64{
				"libredi_connector_last_poll_timestamp_seconds" + labels:       float64(last.Unix()),
				"libredi_connector_last_clean_poll_timestamp_seconds" + labels: float64(last.Unix()),
				"libredi_connector_poll_errors_total" + labels:                 failed,
				"libredi_sftp_gateway_last_clean_sweep_timestamp_seconds":      float64(last.Unix()),
			} {
				if got, ok := value(t, registry, series); !ok || got != want {
					t.Errorf("%s is %v, want %v", series, got, want)
				}
			}
		})
	}
}

// #648: the api refuses the connectors' token for a while. The files that arrive meanwhile stay
// where they are, the count of refusals grows, and they are recorded once the token works: none is set aside.
func TestFilesWaitWhileTheIntakeRefusesTheToken(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var refusing atomic.Bool
			var recorded, refusals atomic.Int32
			refusing.Store(true)
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if refusing.Load() {
					refusals.Add(1)
					w.WriteHeader(status)
					return
				}
				recorded.Add(1)
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{"id":"msg-1"}`))
			}))
			defer api.Close()
			root := t.TempDir()
			src := filepath.Join(root, "erp-out")
			if err := os.MkdirAll(src, 0o750); err != nil {
				t.Fatal(err)
			}
			for i := range 3 {
				if err := os.WriteFile(filepath.Join(src, fmt.Sprintf("invoice-%d.csv", i)), fmt.Appendf(nil, "a;%d\n", i), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			cfg := &Config{ReplicaID: "r1", ArchiveDir: filepath.Join(root, "archive"),
				Intake: &IntakeConfig{URL: api.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
				Endpoints: []Endpoint{{Name: "erp-out", Kind: KindFolder, Folder: &dropfolder.Config{Dir: src},
					Poll: &PollConfig{Interval: Duration(20 * time.Millisecond), MaxFailures: 2}}}}
			if err := cfg.Endpoints[0].Folder.Validate(); err != nil {
				t.Fatal(err)
			}
			registry := obs.NewRegistry()
			var logs bytes.Buffer
			svc, err := New(t.Context(), cfg, func(string) string { return "tok" }, slog.New(slog.NewJSONHandler(&logs, nil)), Options{Metrics: registry})
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan struct{})
			go func() { svc.Run(ctx, time.Second); close(done) }()
			defer func() { cancel(); <-done }()

			refused := func() int {
				t.Helper()
				_, after, ok := strings.Cut(registry.Render(), `libredi_connector_intake_refusals_total{endpoint="erp-out",environment="test"} `)
				value, _, _ := strings.Cut(after, "\n")
				n, err := strconv.Atoi(value)
				if !ok || err != nil {
					t.Fatalf("no count of the refusals: %q, %v", value, err)
				}
				return n
			}
			// More scans than MaxFailures, each refused: one request per scan, as the poll stops there.
			eventually(t, "the refusals", func() bool { return refusals.Load() >= 6 })
			if n := refused(); n < 5 {
				t.Errorf("%d refusals counted, want each", n)
			}
			if left, _ := filepath.Glob(filepath.Join(src, "invoice-*.csv")); len(left) != 3 {
				t.Fatalf("left in the folder: %v, want the three files", left)
			}
			refusing.Store(false)
			eventually(t, "the files", func() bool { return recorded.Load() == 3 })
			before := refused()
			time.Sleep(100 * time.Millisecond) // five scans
			if n := refused(); n != before {
				t.Errorf("refusals still counted once the files are taken: %d, then %d", before, n)
			}
			// Each file taken says the message it became, to follow it from there (docs/observability.md).
			// Its line is written before it leaves the folder.
			eventually(t, "the folder empty", func() bool {
				left, _ := filepath.Glob(filepath.Join(src, "invoice-*.csv"))
				return len(left) == 0
			})
			cancel()
			<-done
			if n := len(regexp.MustCompile(`"msg":"file received","traceId":"[0-9a-f]{32}".*"messageId":"msg-1"`).FindAllString(logs.String(), -1)); n != 3 {
				t.Errorf("%d lines name the message of a file, want 3:\n%s", n, logs.String())
			}
		})
	}
}
