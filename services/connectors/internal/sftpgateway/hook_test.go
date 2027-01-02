package sftpgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// form builds the multipart body SFTPGo's HTTP action sends.
func form(t *testing.T, user, path, content string) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField(FieldUser, user)
	_ = w.WriteField(FieldPath, path)
	fw, err := w.CreateFormFile(FieldFile, "orders.edi")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(fw, content)
	_ = w.Close()
	return &buf, w.FormDataContentType()
}

func post(t *testing.T, h http.Handler, user, pass string, body io.Reader, contentType string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/hooks/sftpgo/upload", body)
	r.Header.Set("Content-Type", contentType)
	if user != "" {
		r.SetBasicAuth(user, pass)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// fakeAPI follows POST /messages/archived: 422 unless the archive holds the object with
// that size, 201 for a new idempotency key, 200 with the same message for a known one.
type fakeAPI struct {
	mu       sync.Mutex
	archive  archive.Archive
	byKey    map[string]string
	requests []api.ArchivedFile
	fail     int
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail > 0 {
		f.fail--
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	var a api.ArchivedFile
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if r.Method != http.MethodPost || r.URL.Path != "/messages/archived" || r.Header.Get("Authorization") != "Bearer test-token" ||
		dec.Decode(&a) != nil || a.Environment != "test" || a.ReceivedAt.IsZero() {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	obj, err := f.archive.Get(r.Context(), archive.Ref(a.ArchiveSha256))
	if err != nil {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return
	}
	n, _ := io.Copy(io.Discard, obj)
	_ = obj.Close()
	if n != int64(a.Size) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return
	}
	f.requests = append(f.requests, a)
	if id, ok := f.byKey[a.IdempotencyKey]; ok {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
		return
	}
	id := "msg-" + string(rune('a'+len(f.byKey)))
	f.byKey[a.IdempotencyKey] = id
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
}

func TestUploadBecomesOneMessageEvenWhenSentAgain(t *testing.T) {
	store := &archive.Memory{}
	// As many times as one call is made: the api is away for longer than a moment.
	api := &fakeAPI{archive: store, byKey: map[string]string{}, fail: intake.DefaultRetry.MaxAttempts}
	srv := httptest.NewServer(api)
	defer srv.Close()
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store,
		Intake: &APIIntake{Client: newIntakeClient(t, srv.URL, "test-token"), Partners: map[string]string{"acme": "p-1"}}}

	var ids []string
	for attempt := range 3 { // the first fails (503): SFTPGo keeps the file and sends it again
		body, ct := formAt(t, "acme", "/in/orders.edi", "1797048895164265382", "UNH+1+ORDERS'")
		w := post(t, hook, "sftpgo", "hook-secret", body, ct)
		if attempt == 0 {
			if w.Code != http.StatusServiceUnavailable {
				t.Fatalf("attempt 0: status %d, want 503", w.Code)
			}
			continue
		}
		if w.Code != http.StatusOK {
			t.Fatalf("attempt %d: status %d: %s", attempt, w.Code, w.Body)
		}
		var got map[string]string
		_ = json.Unmarshal(w.Body.Bytes(), &got)
		ids = append(ids, got["messageId"])
	}
	if len(ids) != 2 || ids[0] != ids[1] || len(api.byKey) != 1 {
		t.Fatalf("message ids %v, %d recorded; want one message", ids, len(api.byKey))
	}
	last := api.requests[len(api.requests)-1]
	if last.PartnerId == nil || *last.PartnerId != "p-1" || last.RemoteName == nil || *last.RemoteName != "acme:/in/orders.edi" ||
		last.Size != 13 || !strings.HasPrefix(last.IdempotencyKey, "sftp:") {
		t.Fatalf("request %+v", last)
	}

	// Another file at the same path is another message.
	body, ct := form(t, "acme", "/in/orders.edi", "UNH+2+ORDERS'")
	if w := post(t, hook, "sftpgo", "hook-secret", body, ct); w.Code != http.StatusOK || len(api.byKey) != 2 {
		t.Fatalf("status %d, %d recorded", w.Code, len(api.byKey))
	}
}

type intakeFunc func(context.Context, Upload) (string, error)

func (f intakeFunc) Receive(ctx context.Context, u Upload) (string, error) { return f(ctx, u) }

func TestHookRejections(t *testing.T) {
	ok := intakeFunc(func(context.Context, Upload) (string, error) { return "m", nil })
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), MaxSize: 8, Intake: ok, Archive: &archive.Memory{}}
	body := func(user, path, content string) (io.Reader, string) {
		b, ct := form(t, user, path, content)
		return b, ct
	}
	cases := []struct {
		name string
		want int
		got  func() int
	}{
		{"no credentials", 401, func() int { b, ct := body("u", "/in/a", "x"); return post(t, hook, "", "", b, ct).Code }},
		{"wrong password", 401, func() int { b, ct := body("u", "/in/a", "x"); return post(t, hook, "sftpgo", "nope", b, ct).Code }},
		{"too large", 413, func() int {
			b, ct := body("u", "/in/a", "123456789")
			return post(t, hook, "sftpgo", "hook-secret", b, ct).Code
		}},
		{"no user", 400, func() int { b, ct := body("", "/in/a", "x"); return post(t, hook, "sftpgo", "hook-secret", b, ct).Code }},
		{"relative path", 400, func() int { b, ct := body("u", "in/a", "x"); return post(t, hook, "sftpgo", "hook-secret", b, ct).Code }},
		{"not multipart", 415, func() int {
			return post(t, hook, "sftpgo", "hook-secret", strings.NewReader("x"), "application/octet-stream").Code
		}},
	}
	for _, c := range cases {
		if got := c.got(); got != c.want {
			t.Errorf("%s: status %d, want %d", c.name, got, c.want)
		}
	}
	rejected := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: &archive.Memory{},
		Intake: intakeFunc(func(context.Context, Upload) (string, error) { return "", ErrRejected })}
	b, ct := form(t, "u", "/in/a", "x")
	if w := post(t, rejected, "sftpgo", "hook-secret", b, ct); w.Code != http.StatusUnprocessableEntity {
		t.Errorf("rejected: status %d", w.Code)
	}
	empty := &Hook{Username: "sftpgo", Intake: ok, Archive: &archive.Memory{}}
	b, ct = form(t, "u", "/in/a", "x")
	if w := post(t, empty, "sftpgo", "", b, ct); w.Code != http.StatusUnauthorized {
		t.Errorf("empty configured password accepted: %d", w.Code)
	}
}

func newIntakeClient(t *testing.T, url, token string) *intake.Client {
	t.Helper()
	c, err := intake.New(intake.Options{URL: url, Token: token, Environment: "test"})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestAPIIntakeClassifiesAnswers(t *testing.T) {
	// Only 413 refuses the file (#648): any other 4xx is the configuration's or the token's.
	for status, rejected := range map[int]bool{413: true, 400: false, 401: false, 403: false, 404: false, 409: false, 422: false, 429: false, 500: false, 503: false} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
		_, err := (&APIIntake{Client: newIntakeClient(t, srv.URL, "")}).Receive(t.Context(), Upload{FileName: "a", Ref: archive.Ref(strings.Repeat("0", 64)), Size: 1})
		srv.Close()
		if err == nil || errors.Is(err, ErrRejected) != rejected {
			t.Errorf("status %d: got %v, rejected should be %v", status, err, rejected)
		}
		// Unavailable or asking to wait: the sweeper stops at it, without counting the file.
		if _, stops := retry.AfterOf(err); stops == rejected {
			t.Errorf("status %d: got %v, stopping the sweep should be %v", status, err, !rejected)
		}
	}
}

// #546: each SFTPGo user's uploads are recorded through its own endpoint in the api, whose
// partner and direction the api takes: two partners and the ERP, side by side. A user the
// gateway maps to none is refused (422: its file stays, for the sweeper once it is named); without
// a map, every user goes through sftp-gateway, as before.
func TestEachUserUploadsThroughItsOwnEndpoint(t *testing.T) {
	store := &archive.Memory{}
	fake := &fakeAPI{archive: store, byKey: map[string]string{}}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store,
		Intake: &APIIntake{Client: newIntakeClient(t, srv.URL, "test-token"),
			Endpoints: map[string]string{"acme": "acme-sftp", "globex": "globex-sftp", "erp": "erp-sftp"}}}
	want := map[string]string{"acme": "acme-sftp", "globex": "globex-sftp", "erp": "erp-sftp"}
	for user := range want {
		body, ct := form(t, user, "/in/"+user+".edi", "UNH+1+ORDERS'"+user)
		if w := post(t, hook, "sftpgo", "hook-secret", body, ct); w.Code != http.StatusOK {
			t.Fatalf("%s: status %d: %s", user, w.Code, w.Body)
		}
	}
	var refused []string
	outcomes := map[Outcome]int{}
	hook.Answered = func(o Outcome) { outcomes[o]++ }
	hook.Refused = func(user string, err error) {
		if errors.Is(err, ErrUnnamedUser) {
			refused = append(refused, user)
		}
	}
	body, ct := form(t, "forgotten", "/in/orders.csv", "H;PO-1")
	if w := post(t, hook, "sftpgo", "hook-secret", body, ct); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("a user the map does not name: status %d, want 422", w.Code)
	}
	if outcomes[OutcomeUnnamed] != 1 || len(outcomes) != 1 {
		t.Errorf("outcomes %v: its files are not those refused for good", outcomes)
	}
	if len(refused) != 1 || refused[0] != "forgotten" {
		t.Fatalf("refused %v; want the forgotten user reported", refused)
	}
	if len(fake.requests) != len(want) {
		t.Fatalf("%d files recorded, want %d", len(fake.requests), len(want))
	}
	for _, r := range fake.requests {
		user, _, _ := strings.Cut(*r.RemoteName, ":")
		if r.EndpointId == nil || *r.EndpointId != want[user] {
			t.Errorf("%s's upload went through %v, want %s", user, r.EndpointId, want[user])
		}
	}
}

// Without sftpGateway.endpoints, every user's uploads go through sftp-gateway, as before #546.
func TestWithoutEndpointsEveryUserGoesThroughTheDefault(t *testing.T) {
	store := &archive.Memory{}
	fake := &fakeAPI{archive: store, byKey: map[string]string{}}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store,
		Intake: &APIIntake{Client: newIntakeClient(t, srv.URL, "test-token")}}
	body, ct := form(t, "acme", "/in/orders.edi", "UNH+1+ORDERS'")
	if w := post(t, hook, "sftpgo", "hook-secret", body, ct); w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	if len(fake.requests) != 1 || fake.requests[0].EndpointId == nil || *fake.requests[0].EndpointId != DefaultEndpoint {
		t.Fatalf("recorded %+v; want through %s", fake.requests, DefaultEndpoint)
	}
}
