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
