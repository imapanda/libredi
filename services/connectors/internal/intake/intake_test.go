package intake

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

var ref = archive.Ref(strings.Repeat("ab", 32))

// capture records the requests it gets and answers with status and body.
type capture struct {
	mu       sync.Mutex
	status   int
	body     string
	requests []*http.Request
	bodies   []string
}

func (c *capture) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var raw json.RawMessage
	_ = json.NewDecoder(r.Body).Decode(&raw)
	c.mu.Lock()
	c.requests = append(c.requests, r)
	c.bodies = append(c.bodies, string(raw))
	c.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(c.status)
	_, _ = w.Write([]byte(c.body))
}

func newClient(t *testing.T, url string, mod func(*Options)) *Client {
	t.Helper()
	o := Options{URL: url, Token: "secret", Environment: "test",
		Now: func() time.Time { return time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC) }}
	if mod != nil {
		mod(&o)
	}
	c, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestRecordSendsTheContractRequest(t *testing.T) {
	fake := &capture{status: http.StatusCreated, body: `{"id":"msg-1"}`}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	trace := obs.NewTrace()

	id, err := newClient(t, srv.URL, nil).Record(obs.WithTrace(t.Context(), trace), File{
		Ref: ref, Size: 42, IdempotencyKey: "k-1", EndpointID: "ep", RemoteName: "orders.edi", PartnerID: "p-1",
	})
	if err != nil || id != "msg-1" {
		t.Fatalf("got %q, %v", id, err)
	}
	r := fake.requests[0]
	if r.Method != http.MethodPost || r.URL.Path != "/messages/archived" || r.URL.RawQuery != "" {
		t.Errorf("request %s %s", r.Method, r.URL)
	}
	if got := r.Header.Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type %q", got)
	}
	if got := r.Header.Get("Authorization"); got != "Bearer secret" {
		t.Errorf("Authorization %q", got)
	}
	if got := r.Header.Get("traceparent"); got != trace.Traceparent() {
		t.Errorf("traceparent %q, want %q", got, trace.Traceparent())
	}
	var sent api.ArchivedFile
	if err := json.Unmarshal([]byte(fake.bodies[0]), &sent); err != nil {
		t.Fatal(err)
	}
	want := api.ArchivedFile{
		Environment: "test", ArchiveSha256: string(ref), Size: 42, IdempotencyKey: "k-1",
		ReceivedAt: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC),
		EndpointId: ptr("ep"), RemoteName: ptr("orders.edi"), PartnerId: ptr("p-1"),
	}
	if !sameFile(sent, want) {
		t.Errorf("body %s", fake.bodies[0])
	}
}

func ptr(s string) *string { return &s }

func sameFile(a, b api.ArchivedFile) bool {
	same := func(x, y *string) bool { return (x == nil) == (y == nil) && (x == nil || *x == *y) }
	return a.Environment == b.Environment && a.ArchiveSha256 == b.ArchiveSha256 && a.Size == b.Size &&
		a.IdempotencyKey == b.IdempotencyKey && a.ReceivedAt.Equal(b.ReceivedAt) &&
		same(a.EndpointId, b.EndpointId) && same(a.RemoteName, b.RemoteName) && same(a.PartnerId, b.PartnerId)
}

func TestRecordLeavesOutAnUnknownPartnerAndSendsNoTraceWithoutOne(t *testing.T) {
	fake := &capture{status: http.StatusOK, body: `{"id":"msg-1"}`}
	srv := httptest.NewServer(fake)
	defer srv.Close()

	if _, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1, IdempotencyKey: "k", EndpointID: "ep"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(fake.bodies[0], "partnerId") {
		t.Errorf("partnerId sent: %s", fake.bodies[0])
	}
	if got := fake.requests[0].Header.Get("traceparent"); got != "" {
		t.Errorf("traceparent %q without a trace", got)
	}
}

func TestRecordKeepsThePathOfTheServer(t *testing.T) {
	for _, suffix := range []string{"", "/"} {
		fake := &capture{status: http.StatusCreated, body: `{"id":"m"}`}
		srv := httptest.NewServer(fake)
		if _, err := newClient(t, srv.URL+"/api/v1"+suffix, nil).Record(t.Context(), File{Ref: ref, Size: 1}); err != nil {
			t.Fatal(err)
		}
		srv.Close()
		if got := fake.requests[0].URL.Path; got != "/api/v1/messages/archived" {
			t.Errorf("server %q: path %q", suffix, got)
		}
	}
}

func TestRecordClassifiesTheAnswers(t *testing.T) {
	for status, permanent := range map[int]bool{
		400: true, 401: true, 403: true, 409: true, 422: true,
		408: false, 429: false, 500: false, 502: false, 503: false,
	} {
		srv := httptest.NewServer(&capture{status: status, body: `{"type":"about:blank","title":"no","status":0}`})
		_, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1})
		srv.Close()
		var refused *StatusError
		if !errors.As(err, &refused) || refused.StatusCode != status || refused.Permanent() != permanent {
			t.Errorf("status %d: got %v, permanent should be %v", status, err, permanent)
		}
		if err != nil && err.Error() != fmt.Sprintf("intake answered %d", status) {
			t.Errorf("status %d: message %q", status, err)
		}
	}
}

func TestRecordNeedsAMessageIDInASuccess(t *testing.T) {
	for name, body := range map[string]string{"empty": ``, "no id": `{"state":"received"}`, "not json": `<html>`, "empty id": `{"id":""}`} {
		for _, status := range []int{http.StatusOK, http.StatusCreated} {
			srv := httptest.NewServer(&capture{status: status, body: body})
			_, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1})
			srv.Close()
			if !errors.Is(err, ErrNoMessageID) {
				t.Errorf("%s with %d: got %v", name, status, err)
			}
			var refused *StatusError
			if errors.As(err, &refused) {
				t.Errorf("%s with %d: a retryable answer must not be a status error", name, status)
			}
		}
	}
}

func TestRecordReadsAtMostAMegabyteOfAnswer(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(strings.Repeat(" ", maxAnswer) + `{"id":"too-late"}`))
	}))
	defer srv.Close()
	if _, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1}); !errors.Is(err, ErrNoMessageID) {
		t.Fatalf("got %v: the id after the first megabyte was read", err)
	}
}

func TestRecordTransportErrorsAreNotRefusals(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	_, err := newClient(t, url, nil).Record(t.Context(), File{Ref: ref, Size: 1})
	var refused *StatusError
	if err == nil || errors.As(err, &refused) || errors.Is(err, ErrNoMessageID) {
		t.Fatalf("got %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := newClient(t, url, nil).Record(ctx, File{Ref: ref, Size: 1}); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled context gave %v", err)
	}
}

func TestNewRefusesAnUnparsableURL(t *testing.T) {
	if _, err := New(Options{URL: "http://api:80%zz", Environment: "test"}); err == nil {
		t.Fatal("accepted")
	}
}

// Retry-After in seconds or as a date, within a day; what cannot be read is no wait.
func TestRetryAfter(t *testing.T) {
	now := time.Date(2026, 12, 12, 2, 0, 0, 0, time.UTC)
	for v, want := range map[string]time.Duration{
		"":                              0,
		"120":                           2 * time.Minute,
		"0":                             0,
		"-5":                            0,
		"999999":                        maxRetryAfter,
		"99999999999999999999999":       maxRetryAfter, // more than an int64
		"-99999999999999999999999":      0,
		"Sat, 12 Dec 2026 02:30:00 GMT": 30 * time.Minute,
		"Fri, 11 Dec 2026 02:30:00 GMT": 0, // past
		"soon":                          0,
	} {
		if got := retryAfter(v, now); got != want {
			t.Errorf("Retry-After %q: %v, want %v", v, got, want)
		}
	}
}
