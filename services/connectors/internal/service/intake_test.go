package service

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// A file received at an endpoint reaches the intake with the endpoint, its remote name, the
// partner of the endpoint, an idempotency key made of the endpoint and the content, and the
// trace of the poll; the answer decides whether the file is tried again.
func TestReceiveRecordsTheFileAndClassifiesTheAnswer(t *testing.T) {
	ref := archive.Ref(strings.Repeat("cd", 32))
	for status, permanent := range map[int]bool{
		http.StatusCreated: false, http.StatusOK: false,
		http.StatusUnprocessableEntity: true, http.StatusBadRequest: true,
		http.StatusTooManyRequests: false, http.StatusServiceUnavailable: false,
	} {
		var got api.ArchivedFile
		var traceparent, authorization string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&got)
			traceparent, authorization = r.Header.Get("traceparent"), r.Header.Get("Authorization")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"id":"msg-1"}`))
		}))
		in, err := newIntake(&IntakeConfig{URL: srv.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
			func(string) string { return "tok" })
		if err != nil {
			t.Fatal(err)
		}
		trace := obs.NewTrace()
		_, err = receive(obs.WithTrace(t.Context(), trace), in, "", "sftp-acme", "p-1", "orders.edi", ref, 12)
		srv.Close()

		if status >= 400 {
			if err == nil || retry.IsPermanent(err) != permanent {
				t.Errorf("status %d: got %v, permanent should be %v", status, err, permanent)
			}
			// Unavailable or asking to wait: not the file's failure, the poll stops at it.
			if _, stops := retry.AfterOf(err); stops == permanent {
				t.Errorf("status %d: got %v, stopping the poll should be %v", status, err, !permanent)
			}
		} else if err != nil {
			t.Errorf("status %d: %v", status, err)
		}
		if got.Environment != "test" || got.ArchiveSha256 != string(ref) || got.Size != 12 ||
			got.IdempotencyKey != "connectors:sftp-acme:"+string(ref) ||
			got.EndpointId == nil || *got.EndpointId != "sftp-acme" ||
			got.RemoteName == nil || *got.RemoteName != "orders.edi" ||
			got.PartnerId == nil || *got.PartnerId != "p-1" || got.ReceivedAt.IsZero() {
			t.Errorf("status %d: the intake got %+v", status, got)
		}
		if traceparent != trace.Traceparent() || authorization != "Bearer tok" {
			t.Errorf("status %d: traceparent %q, authorization %q", status, traceparent, authorization)
		}
	}
}

// A file from an endpoint with no partner (the ERP's) is sent without partnerId.
func TestReceiveWithoutPartnerSendsNone(t *testing.T) {
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var raw json.RawMessage
		_ = json.NewDecoder(r.Body).Decode(&raw)
		body = string(raw)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"msg-1"}`))
	}))
	defer srv.Close()
	in, err := newIntake(&IntakeConfig{URL: srv.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
		func(string) string { return "tok" })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := receive(t.Context(), in, "", "erp-out", "", "a.csv", archive.Ref(strings.Repeat("ef", 32)), 1); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(body, "partnerId") {
		t.Errorf("partnerId sent: %s", body)
	}
}

// #480's quotas: a 429 is a wait the source honours (its Retry-After, a minute without one), a
// 413 a refusal for good, which sets the file aside (#275). The intake unavailable stops the poll
// too, without counting against the file.
func TestReceiveHonoursRetryAfterAndRefusesFor413(t *testing.T) {
	ref := archive.Ref(strings.Repeat("cd", 32))
	for _, c := range []struct {
		status     int
		header     string
		wait       time.Duration
		later, end bool
	}{
		{http.StatusTooManyRequests, "120", 2 * time.Minute, true, false},
		{http.StatusTooManyRequests, "", time.Minute, true, false},
		{http.StatusTooManyRequests, "999999999", 24 * time.Hour, true, false},
		{http.StatusRequestEntityTooLarge, "", 0, false, true},
		{http.StatusServiceUnavailable, "30", 30 * time.Second, true, false}, // unavailable: the poll stops
		{http.StatusInternalServerError, "", 0, true, false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if c.header != "" {
				w.Header().Set("Retry-After", c.header)
			}
			w.WriteHeader(c.status)
		}))
		in, err := newIntake(&IntakeConfig{URL: srv.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
			func(string) string { return "tok" })
		if err != nil {
			t.Fatal(err)
		}
		_, err = receive(t.Context(), in, "test", "erp-out", "", "a.csv", ref, 1)
		srv.Close()
		wait, later := retry.AfterOf(err)
		if later != c.later || wait != c.wait || retry.IsPermanent(err) != c.end {
			t.Errorf("status %d, Retry-After %q: wait %v (%v), permanent %v", c.status, c.header, wait, later, retry.IsPermanent(err))
		}
	}
}
