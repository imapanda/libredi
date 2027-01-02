package service

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/circuit"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// An api that keeps failing is left alone by every source: the file stays where it is, its source is
// told for how long, and the operator sees it in the log and in the metrics.
func TestTheSourcesLeaveAnAPIThatKeepsFailingAlone(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()
	var logs bytes.Buffer
	metrics := obs.NewRegistry()
	in, err := newIntake(&IntakeConfig{URL: srv.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
		func(string) string { return "tok" }, apiCircuit(slog.New(slog.NewJSONHandler(&logs, nil)), metrics), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(metrics.Render(), `libredi_circuit_open{dependency="api"} 0`+"\n") {
		t.Errorf("before any failure: %s", metrics.Render())
	}
	file := receivedFile{"a.csv", "", archive.Ref(strings.Repeat("cd", 32)), 1}
	var open *circuit.OpenError
	for range intakeFailures {
		if _, err = receive(t.Context(), in, "test", "erp-out", "", file); errors.As(err, &open) {
			break
		}
	}
	after, later := retry.AfterOf(err)
	if open == nil || !later || after <= 0 || retry.IsPermanent(err) {
		t.Fatalf("got %v, later %v after %v", err, later, after)
	}
	if calls.Load() != intakeFailures {
		t.Errorf("%d calls, want %d", calls.Load(), intakeFailures)
	}
	if !strings.Contains(metrics.Render(), `libredi_circuit_open{dependency="api"} 1`+"\n") {
		t.Errorf("the metric does not say so: %s", metrics.Render())
	}
	if want := fmt.Sprintf(`libredi_dependency_failures_total{dependency="api"} %d`+"\n", intakeFailures); !strings.Contains(metrics.Render(), want) {
		t.Errorf("no %q in %s", want, metrics.Render())
	}
	if !strings.Contains(logs.String(), `"level":"WARN","msg":"the api keeps failing: it is not called for a while","openMs":5000`) {
		t.Errorf("the log does not say so: %s", logs.String())
	}
}
