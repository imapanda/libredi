package service

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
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
// partner of the endpoint, an idempotency key made of the endpoint and the file, and the
// trace of the poll; the answer decides whether the file is tried again.
func TestReceiveRecordsTheFileAndClassifiesTheAnswer(t *testing.T) {
	ref := archive.Ref(strings.Repeat("cd", 32))
	for status, permanent := range map[int]bool{
		http.StatusCreated: false, http.StatusOK: false,
		http.StatusRequestEntityTooLarge: true,
		// Not the file's (#648): it stays, and the poll stops at it.
		http.StatusUnprocessableEntity: false, http.StatusBadRequest: false, http.StatusUnauthorized: false, http.StatusForbidden: false,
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
			func(string) string { return "tok" }, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		trace := obs.NewTrace()
		file := receivedFile{"orders.edi", writtenAt(time.Unix(1_800_000_000, 0)), ref, 12}
		recorded, err := receive(obs.WithTrace(t.Context(), trace), in, "", "sftp-acme", "p-1", file)
		srv.Close()

		if status >= 400 {
			if err == nil || retry.IsPermanent(err) != permanent {
				t.Errorf("status %d: got %v, permanent should be %v", status, err, permanent)
			}
			// Unavailable or asking to wait: not the file's failure, the poll stops at it.
			if _, stops := retry.AfterOf(err); stops == permanent {
				t.Errorf("status %d: got %v, stopping the poll should be %v", status, err, !permanent)
			}
		} else if err != nil || recorded.MessageID != "msg-1" || recorded.Earlier != (status == http.StatusOK) {
			t.Errorf("status %d: %+v, %v", status, recorded, err)
		}
		if got.Environment != "test" || got.ArchiveSha256 != string(ref) || got.Size != 12 ||
			got.IdempotencyKey != file.key("sftp-acme") ||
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
		func(string) string { return "tok" }, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := receive(t.Context(), in, "", "erp-out", "", receivedFile{"a.csv", "", archive.Ref(strings.Repeat("ef", 32)), 1}); err != nil {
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
			func(string) string { return "tok" }, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		_, err = receive(t.Context(), in, "test", "erp-out", "", receivedFile{"a.csv", "", ref, 1})
		srv.Close()
		wait, later := retry.AfterOf(err)
		if later != c.later || wait != c.wait || retry.IsPermanent(err) != c.end {
			t.Errorf("status %d, Retry-After %q: wait %v (%v), permanent %v", c.status, c.header, wait, later, retry.IsPermanent(err))
		}
	}
}

// #579: the key is the same each time a source offers a file, and another for the same file sent
// again: written at another time, in another mail, or under another name.
func TestTheKeyOfAFileTellsItFromTheSameFileSentAgain(t *testing.T) {
	at := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	ref := archive.Ref(strings.Repeat("cd", 32))
	file := receivedFile{"in/orders.edi", writtenAt(at), ref, 12}
	if again := (receivedFile{"in/orders.edi", writtenAt(at.In(time.FixedZone("", 3600))), ref, 12}); again.key("acme") != file.key("acme") {
		t.Error("the same file offered again has another key")
	}
	keys := map[string]string{file.key("acme"): "the file"}
	for what, f := range map[string]receivedFile{
		"written a second later":     {"in/orders.edi", writtenAt(at.Add(time.Second)), ref, 12},
		"under another name":         {"in/orders-2.edi", writtenAt(at), ref, 12},
		"of another content":         {"in/orders.edi", writtenAt(at), archive.Ref(strings.Repeat("ab", 32)), 12},
		"in a mail":                  {"in/orders.edi", "mail:a@example", ref, 12},
		"in another mail":            {"in/orders.edi", "mail:b@example", ref, 12},
		"fields that run together":   {"in/orders.edif", strings.TrimPrefix(writtenAt(at), "f"), ref, 12},
		"from an endpoint unwritten": {"in/orders.edi", "", ref, 12},
	} {
		if same, ok := keys[f.key("acme")]; ok {
			t.Errorf("the file %s has the key of %s", what, same)
		}
		keys[f.key("acme")] = what
	}
	if file.key("globex") == file.key("acme") {
		t.Error("two endpoints share a key")
	}
	if key := (receivedFile{strings.Repeat("é", 500) + "\n", "mail:<a b>", ref, 12}).key("acme"); !idempotencyKey.MatchString(key) {
		t.Errorf("key %q is not one the api takes", key)
	}
}

// idempotencyKey is the pattern of contracts/openapi/api.yaml (ArchivedFile).
var idempotencyKey = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,255}$`)
