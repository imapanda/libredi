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
	"unicode/utf16"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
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
		Now:   func() time.Time { return time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC) },
		Sleep: func(ctx context.Context, _ time.Duration) error { return ctx.Err() }}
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

	recorded, err := newClient(t, srv.URL, nil).Record(obs.WithTrace(t.Context(), trace), File{
		Ref: ref, Size: 42, IdempotencyKey: "k-1", EndpointID: "ep", RemoteName: "orders.edi", PartnerID: "p-1",
	})
	if err != nil || recorded != (Recorded{MessageID: "msg-1"}) {
		t.Fatalf("got %+v, %v", recorded, err)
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

	// 200: the key had its message already.
	if recorded, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1, IdempotencyKey: "k", EndpointID: "ep"}); err != nil || !recorded.Earlier {
		t.Fatalf("got %+v, %v", recorded, err)
	}
	if strings.Contains(fake.bodies[0], "partnerId") {
		t.Errorf("partnerId sent: %s", fake.bodies[0])
	}
	if got := fake.requests[0].Header.Get("traceparent"); got != "" {
		t.Errorf("traceparent %q without a trace", got)
	}
}

// A part of a mail may have no name. The api refuses an empty one, as it would a request it does not
// understand: it is left out (#908).
func TestRecordLeavesOutTheNameOfAFileWithoutOne(t *testing.T) {
	fake := &capture{status: http.StatusCreated, body: `{"id":"msg-1"}`}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	if _, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1, IdempotencyKey: "k", EndpointID: "ep"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(fake.bodies[0], "remoteName") {
		t.Errorf("sent %s", fake.bodies[0])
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
	// Only 413 is about the file. Any other 4xx is about the caller, and every file would get it
	// (#648): a token expired (401, 403), an endpoint the api does not have (422).
	type answer struct {
		file, caller bool
		code         string
	}
	for status, want := range map[int]answer{
		413: {true, false, "FILE_REFUSED"},
		400: {false, true, "INTAKE_REFUSED"}, 401: {false, true, "INTAKE_TOKEN_REFUSED"}, 403: {false, true, "INTAKE_TOKEN_REFUSED"},
		404: {false, true, "INTAKE_REFUSED"}, 409: {false, true, "INTAKE_REFUSED"}, 422: {false, true, "INTAKE_REFUSED"},
		408: {}, 429: {}, 500: {}, 502: {}, 503: {},
	} {
		srv := httptest.NewServer(&capture{status: status, body: `{"type":"about:blank","title":"no","status":0}`})
		_, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1})
		srv.Close()
		var refused *StatusError
		if !errors.As(err, &refused) || refused.StatusCode != status {
			t.Fatalf("status %d: got %v", status, err)
		}
		if got := (answer{refused.RefusesTheFile(), refused.RefusesTheCaller(), refused.Code()}); got != want {
			t.Errorf("status %d: %+v, want %+v", status, got, want)
		}
		// A file refused is set aside; for anything else, the source keeps it and stops there.
		classified := Classify(err)
		_, later := retry.AfterOf(classified)
		if retry.IsPermanent(classified) != want.file || later == want.file || !errors.Is(classified, err) {
			t.Errorf("status %d: classified permanent %v, later %v", status, retry.IsPermanent(classified), later)
		}
		if err != nil && err.Error() != fmt.Sprintf("intake answered %d", status) {
			t.Errorf("status %d: message %q", status, err)
		}
	}
}

// What an administrator turned off in the api is no fault of the connectors: the file waits, and no
// refusal of the caller is counted, whose alert would hide a real one.
func TestRecordTellsWhatIsTurnedOff(t *testing.T) {
	for code, off := range map[string]bool{"ENDPOINT_DISABLED": true, "PARTNER_INACTIVE": true, "IDEMPOTENCY_KEY_REUSED": false, "": false} {
		srv := httptest.NewServer(&capture{status: http.StatusConflict, body: `{"type":"about:blank","title":"Conflict","status":409,"code":"` + code + `"}`})
		_, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1})
		srv.Close()
		var refused *StatusError
		if !errors.As(err, &refused) {
			t.Fatalf("%q: got %v", code, err)
		}
		if refused.TurnedOff() != off || refused.RefusesTheCaller() == off || (refused.Code() == "INTAKE_TURNED_OFF") != off {
			t.Errorf("%q: turned off %v, the caller's %v, %s", code, refused.TurnedOff(), refused.RefusesTheCaller(), refused.Code())
		}
		classified := Classify(err)
		if _, later := retry.AfterOf(classified); !later || retry.IsPermanent(classified) {
			t.Errorf("%q: the file does not wait: %v", code, classified)
		}
	}
}

// A file the contract has no place for never reaches the api, whose 400 would be taken for a
// refusal of the caller and hold back every other file.
func TestRecordRefusesAFileTheContractHasNoPlaceFor(t *testing.T) {
	fake := &capture{status: http.StatusCreated, body: `{"id":"m"}`}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	for name, c := range map[string]struct {
		file File
		want error
	}{
		"empty":            {File{Ref: ref, RemoteName: "a.edi"}, ErrEmptyFile},
		"a name too long":  {File{Ref: ref, Size: 1, RemoteName: strings.Repeat("a", 1025)}, ErrFileName},
		"in UTF-16 units":  {File{Ref: ref, Size: 1, RemoteName: strings.Repeat("\U0001F4E6", 513)}, ErrFileName},
		"no name":          {File{Ref: ref, Size: 1}, nil},
		"the longest name": {File{Ref: ref, Size: 1, RemoteName: strings.Repeat("é", 1024)}, nil},
	} {
		_, err := newClient(t, srv.URL, nil).Record(t.Context(), c.file)
		if !errors.Is(err, c.want) || retry.IsPermanent(Classify(err)) != (c.want != nil) {
			t.Errorf("%s: got %v, want %v", name, err, c.want)
		}
	}
	if len(fake.requests) != 2 {
		t.Errorf("%d requests, want those of the longest name and of none", len(fake.requests))
	}
}

// A name that a sender chose becomes one the contract takes, whatever it holds.
func TestFileNameIsOneTheContractTakes(t *testing.T) {
	for name, want := range map[string]string{
		"orders.edi": "orders.edi", "orders é 2030.edi": "orders é 2030.edi",
		"../../etc/passwd": "passwd", `C:\out\orders.edi`: "orders.edi", "a\x00b\r\n.edi": "ab.edi", "  a.edi ": "a.edi",
		"": "none", ".": "none", "..": "none", "/": "none", "\x00\x01": "none", " ": "none", "a/": "a", "\xff\xfe.edi": ".edi",
		strings.Repeat("a", 2000) + ".edi": strings.Repeat("a", 1020) + ".edi",
	} {
		if got := FileName(name, "none"); got != want {
			t.Errorf("FileName(%.40q) = %.40q, want %.40q", name, got, want)
		}
	}
}

// A name with bytes the api could not keep is recorded, and found, with U+FFFD in their place.
func TestNamesTheAPICannotKeep(t *testing.T) {
	const sent, kept = "comm\xe9\x00e.edi", "comm\ufffd\ufffde.edi" // Latin-1, and a zero byte
	fake := &capture{status: http.StatusCreated, body: `{"id":"m"}`}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	if _, err := newClient(t, srv.URL, nil).Record(t.Context(), File{Ref: ref, Size: 1, RemoteName: sent}); err != nil {
		t.Fatal(err)
	}
	var file struct{ RemoteName string }
	if err := json.Unmarshal([]byte(fake.bodies[0]), &file); err != nil || file.RemoteName != kept {
		t.Errorf("recorded as %q, %v", file.RemoteName, err)
	}
	found := httptest.NewServer(&capture{status: http.StatusOK,
		body: fmt.Sprintf(`{"items":[{"id":"m","fileName":%q,"fileSha256":%q,"receivedAt":"2030-01-02T03:04:05Z","replayOf":null}],"nextCursor":null}`, kept, ref)})
	defer found.Close()
	if id, err := newClient(t, found.URL, nil).Find(t.Context(), File{Ref: ref, RemoteName: sent}, time.Time{}, func(string) bool { return false }); id != "m" || err != nil {
		t.Errorf("found %q, %v", id, err)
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

// Find asks for the messages of the file's name since a time, and takes the newest of the same
// file: its whole name, its content, and received rather than replayed.
func TestFindTakesTheMessageOfTheSameFile(t *testing.T) {
	since := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	message := func(id, name, sha, at, replayOf string) string {
		return fmt.Sprintf(`{"id":%q,"fileName":%q,"fileSha256":%q,"receivedAt":%q,"replayOf":%s}`, id, name, sha, at, replayOf)
	}
	const later, before = "2030-01-02T03:05:00.000Z", "2030-01-02T03:04:04.999Z"
	other := strings.Repeat("cd", 32)
	same := message("the-one", "acme:/in/a.edi", string(ref), later, "null")
	for name, c := range map[string]struct {
		items []string
		want  string
	}{
		"none":             {nil, ""},
		"the file":         {[]string{same}, "the-one"},
		"at the very time": {[]string{message("m", "acme:/in/a.edi", string(ref), "2030-01-02T03:04:05.000Z", "null")}, "m"},
		"after others": {[]string{
			message("longer name", "acme:/in/a.edi.old", string(ref), later, "null"),
			message("other content", "acme:/in/a.edi", other, later, "null"),
			message("a replay", "acme:/in/a.edi", string(ref), later, `"the-one"`), same}, "the-one"},
		"after one it is not": {[]string{message("not this one", "acme:/in/a.edi", string(ref), later, "null"), same}, "the-one"},
		"received before":     {[]string{message("m", "acme:/in/a.edi", string(ref), before, "null")}, ""},
		"without a name":      {[]string{`{"id":"m","fileName":null,"fileSha256":"` + string(ref) + `","receivedAt":"` + later + `","replayOf":null}`}, ""},
	} {
		fake := &capture{status: http.StatusOK, body: `{"items":[` + strings.Join(c.items, ",") + `],"nextCursor":null}`}
		srv := httptest.NewServer(fake)
		got, err := newClient(t, srv.URL+"/base", nil).Find(t.Context(), File{Ref: ref, RemoteName: "acme:/in/a.edi", Environment: "production"}, since, func(id string) bool { return id == "not this one" })
		srv.Close()
		if err != nil || got != c.want {
			t.Errorf("%s: got %q, %v, want %q", name, got, err, c.want)
		}
		r := fake.requests[0]
		if q := r.URL.Query(); r.Method != http.MethodGet || r.URL.Path != "/base/messages" || r.Header.Get("Authorization") != "Bearer secret" ||
			q.Get("environment") != "production" || q.Get("q") != "acme:/in/a.edi" || q.Get("receivedFrom") != "2030-01-02T03:04:05Z" || q.Get("limit") != "100" {
			t.Errorf("%s: request %s %s", name, r.Method, r.URL)
		}
	}
}

// The api's answers to Find are classified as those to Record; a name longer than its filter
// takes is looked for by its end.
func TestFindFailuresAndLongNames(t *testing.T) {
	for status, caller := range map[int]bool{http.StatusForbidden: true, http.StatusServiceUnavailable: false, http.StatusTooManyRequests: false} {
		srv := httptest.NewServer(&capture{status: status, body: `{}`})
		_, err := newClient(t, srv.URL, nil).Find(t.Context(), File{Ref: ref, RemoteName: "a"}, time.Time{}, nil)
		srv.Close()
		var refused *StatusError
		if !errors.As(err, &refused) || refused.StatusCode != status || refused.RefusesTheCaller() != caller {
			t.Errorf("status %d: %v", status, err)
		}
	}
	srv := httptest.NewServer(&capture{status: http.StatusOK, body: `not json`})
	if _, err := newClient(t, srv.URL, nil).Find(t.Context(), File{Ref: ref, RemoteName: "a"}, time.Time{}, nil); err == nil {
		t.Error("an answer that is not a list gave no error")
	}
	srv.Close()
	fake := &capture{status: http.StatusOK, body: `{"items":[],"nextCursor":null}`}
	srv = httptest.NewServer(fake)
	defer srv.Close()
	long := strings.Repeat("\U0001F4E6", 150) + ".edi"
	if _, err := newClient(t, srv.URL, nil).Find(t.Context(), File{Ref: ref, RemoteName: long}, time.Time{}, nil); err != nil {
		t.Fatal(err)
	}
	if q := fake.requests[0].URL.Query().Get("q"); !strings.HasSuffix(long, q) || len(utf16.Encode([]rune(q))) > 200 || !strings.HasSuffix(q, ".edi") {
		t.Errorf("asked for %q", q)
	}
}
