package webhook

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

var (
	key       = []byte("test-signing-key")
	fastRetry = retry.Policy{MaxAttempts: 3, Initial: time.Millisecond, Max: 5 * time.Millisecond}
)

func env(name string) string {
	if name == "HOOK_SECRET" {
		return string(key)
	}
	return ""
}

func newSender(t *testing.T, srv *httptest.Server) *Sender {
	t.Helper()
	s, err := NewSender(Config{URL: srv.URL, Secret: secret.Ref{Env: "HOOK_SECRET"}}, env, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = fastRetry
	return s
}

// The receivers check this signature with code of their own (docs/compatibility.md): this value was
// computed with another implementation, and never changes.
func TestSignatureIsTheOneReceiversCheck(t *testing.T) {
	got := Sign([]byte("a-fictitious-secret-of-32-characters"), 1767225600, []byte(`{"type":"libredi.alert"}`))
	const want = "sha256=4a188af6e6d23f0e73bac73693581d71c359d6edc8799bde4edd37098c143452"
	if got != want {
		t.Errorf("Sign = %s, want %s", got, want)
	}
	if HeaderTimestamp != "Libredi-Timestamp" || HeaderSignature != "Libredi-Signature" ||
		HeaderIdempotency != "Idempotency-Key" {
		t.Error("a header of the webhooks has another name")
	}
}

// The Sender and the Receiver agree end to end, through a retry.
func TestSendToReceiverWithRetry(t *testing.T) {
	a := &archive.Memory{}
	var keys []string
	var failures atomic.Int32
	failures.Store(1)
	rc := &Receiver{Endpoint: "erp", Secrets: [][]byte{[]byte("old"), key}, Archive: a,
		Deliver: func(_ context.Context, r Received) error { keys = append(keys, r.IdempotencyKey); return nil }}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failures.Add(-1) >= 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		rc.ServeHTTP(w, r)
	}))
	defer srv.Close()
	res, err := newSender(t, srv).Send(t.Context(), "msg-1", "application/xml", []byte("<order/>"))
	if err != nil || res.Status != http.StatusAccepted || res.Attempts != 2 {
		t.Fatalf("got %+v, %v", res, err)
	}
	if len(keys) != 1 || keys[0] != "msg-1" || a.Len() != 1 {
		t.Fatalf("delivered keys %v, archive %d", keys, a.Len())
	}
}

// A receiver that says when to come back is not called again before: the job waits that long.
func TestSendKeepsTheWaitTheReceiverAsksFor(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "600")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()
	_, err := newSender(t, srv).Send(t.Context(), "msg-1", "application/xml", []byte("<order/>"))
	var status StatusError
	if wait, _ := retry.AfterOf(err); wait != 10*time.Minute || !errors.As(err, &status) || retry.IsPermanent(err) {
		t.Errorf("got %v, a wait of %v", err, wait)
	}
	if n := calls.Load(); n != 1 {
		t.Errorf("%d calls, want one", n)
	}
}

func TestSendDoesNotRetryClientErrorsOrFollowRedirects(t *testing.T) {
	for _, status := range []int{http.StatusBadRequest, http.StatusFound} {
		var calls atomic.Int32
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			calls.Add(1)
			w.Header().Set("Location", "https://elsewhere.invalid/")
			w.WriteHeader(status)
		}))
		res, err := newSender(t, srv).Send(t.Context(), "k", "text/plain", []byte("x"))
		srv.Close()
		var se StatusError
		if !errors.As(err, &se) || se.Status != status || res.Attempts != 1 || calls.Load() != 1 {
			t.Fatalf("status %d: got %+v, %v after %d calls", status, res, err, calls.Load())
		}
	}
}

// Without a client of its own, the sender dials through the egress policy: a URL on the
// internal network is refused before any request, at once, and a redirect is not followed.
func TestSendGoesThroughTheEgressPolicy(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Location", "http://169.254.169.254/latest/meta-data/")
		w.WriteHeader(http.StatusFound)
	}))
	defer srv.Close()
	t.Cleanup(egress.Reset)
	s, err := NewSender(Config{URL: srv.URL, AllowHTTP: true, Secret: secret.Ref{Env: "HOOK_SECRET"}}, env, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = fastRetry

	egress.SetDefault(egress.Policy{})
	res, err := s.Send(t.Context(), "k", "text/plain", []byte("x"))
	if egress.Code(err) != "DESTINATION_FORBIDDEN" || res.Attempts != 1 || calls.Load() != 0 {
		t.Fatalf("got %+v, %v after %d calls", res, err, calls.Load())
	}

	allowLocal, _ := egress.ParseAllow([]string{"127.0.0.0/8"})
	egress.SetDefault(allowLocal)
	res, err = s.Send(t.Context(), "k", "text/plain", []byte("x"))
	var se StatusError
	if !errors.As(err, &se) || se.Status != http.StatusFound || calls.Load() != 1 {
		t.Fatalf("got %+v, %v after %d calls", res, err, calls.Load())
	}
}

func TestReceiverRejections(t *testing.T) {
	now := time.Unix(1_767_225_600, 0)
	rc := &Receiver{Secrets: [][]byte{key}, Archive: &archive.Memory{}, MaxBody: 16, Now: func() time.Time { return now },
		Deliver: func(context.Context, Received) error { return nil }}
	request := func(ts time.Time, body, sig string) int {
		r := httptest.NewRequest(http.MethodPost, "/hooks/erp", strings.NewReader(body))
		r.Header.Set(HeaderTimestamp, fmtInt(ts.Unix()))
		if sig == "" {
			sig = Sign(key, ts.Unix(), []byte(body))
		}
		r.Header.Set(HeaderSignature, sig)
		w := httptest.NewRecorder()
		rc.ServeHTTP(w, r)
		return w.Code
	}
	cases := []struct {
		name string
		code int
		got  int
	}{
		{"valid", http.StatusAccepted, request(now, "hello", "")},
		{"tampered body", http.StatusUnauthorized, request(now, "hello", Sign(key, now.Unix(), []byte("other")))},
		{"wrong secret", http.StatusUnauthorized, request(now, "hello", Sign([]byte("nope"), now.Unix(), []byte("hello")))},
		{"not hex", http.StatusUnauthorized, request(now, "hello", "sha256=zz")},
		{"stale", http.StatusUnauthorized, request(now.Add(-6*time.Minute), "hello", "")},
		{"future", http.StatusUnauthorized, request(now.Add(6*time.Minute), "hello", "")},
		{"too large", http.StatusRequestEntityTooLarge, request(now, strings.Repeat("x", 17), "")},
	}
	for _, c := range cases {
		if c.got != c.code {
			t.Errorf("%s: status %d, want %d", c.name, c.got, c.code)
		}
	}
	w := httptest.NewRecorder()
	rc.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/", strings.NewReader("x")))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("unsigned: status %d", w.Code)
	}
	w = httptest.NewRecorder()
	rc.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET: status %d", w.Code)
	}
}

func TestReceiverAsksForARetryWhenDeliveryFails(t *testing.T) {
	rc := &Receiver{Secrets: [][]byte{key}, Archive: &archive.Memory{},
		Deliver: func(context.Context, Received) error { return errors.New("queue down") }}
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader("x"))
	ts := time.Now().Unix()
	r.Header.Set(HeaderTimestamp, fmtInt(ts))
	r.Header.Set(HeaderSignature, Sign(key, ts, []byte("x")))
	w := httptest.NewRecorder()
	rc.ServeHTTP(w, r)
	if b, _ := io.ReadAll(w.Body); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status %d: %s", w.Code, b)
	}
}

func TestConfigValidation(t *testing.T) {
	ok := secret.Ref{Env: "HOOK_SECRET"}
	for _, c := range []Config{
		{URL: "http://erp.internal/hook", Secret: ok},
		{URL: "ftp://x/y", Secret: ok},
		{URL: "https://user:pass@x/y", Secret: ok},
		{URL: "/relative", Secret: ok},
		{URL: "https://x/y"},
	} {
		if c.Validate() == nil {
			t.Errorf("%+v accepted", c)
		}
	}
	if (Config{URL: "http://erp.internal/hook", Secret: ok, AllowHTTP: true}).Validate() != nil {
		t.Error("http with allowHttp refused")
	}
}

func fmtInt(v int64) string { return strconv.FormatInt(v, 10) }

// Errors name the scheme and host of a webhook, never its path, query or user information,
// which hold its secrets (#469).
func TestErrorsDoNotQuoteTheSecretsOfTheURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	addr := srv.Listener.Addr().String()
	srv.Close() // nothing answers there any more
	s, err := NewSender(Config{
		URL:    "https://" + addr + "/services/T000/B000/PATHSECRET?token=QUERYSECRET",
		Secret: secret.Ref{Env: "HOOK_SECRET"},
	}, env, &http.Client{})
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = retry.Policy{MaxAttempts: 1, Initial: time.Millisecond, Max: time.Millisecond}
	_, err = s.Send(t.Context(), "k", "text/plain", []byte("x"))
	if err == nil {
		t.Fatal("sent to a closed port")
	}
	for _, leak := range []string{"PATHSECRET", "QUERYSECRET", "/services"} {
		if strings.Contains(err.Error(), leak) {
			t.Errorf("the error quotes %q: %v", leak, err)
		}
	}
	if !strings.Contains(err.Error(), "https://"+addr) {
		t.Errorf("the error does not say which host: %v", err)
	}
	bad := Config{URL: "ftp://user:PASSWORD@x/y?token=QUERYSECRET", Secret: secret.Ref{Env: "HOOK_SECRET"}}.Validate()
	if bad == nil || strings.Contains(bad.Error(), "PASSWORD") || strings.Contains(bad.Error(), "QUERYSECRET") {
		t.Errorf("validation error: %v", bad)
	}
	broken := Config{URL: "https://x/%zz?token=QUERYSECRET", Secret: secret.Ref{Env: "HOOK_SECRET"}}.Validate()
	if broken == nil || strings.Contains(broken.Error(), "QUERYSECRET") {
		t.Errorf("parse error: %v", broken)
	}
}

// The cause of a net/http error, without the URL it quotes, keeps its class (#469).
func TestWithoutURLKeepsTheCause(t *testing.T) {
	cause := retry.Permanent(io.ErrUnexpectedEOF)
	err := withoutURL(&url.Error{Op: "Post", URL: "https://hooks.example.org/PATHSECRET", Err: cause})
	if strings.Contains(err.Error(), "PATHSECRET") || !retry.IsPermanent(err) || !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("got %v", err)
	}
	if withoutURL(io.EOF) != io.EOF {
		t.Fatal("an error that quotes no URL is changed")
	}
}
