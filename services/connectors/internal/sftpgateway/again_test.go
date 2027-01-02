package sftpgateway

import (
	"bytes"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// formAt is the form of the upload rule, with the time of SFTPGo's event.
func formAt(t *testing.T, user, path, at, content string) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField(FieldUser, user)
	_ = w.WriteField(FieldPath, path)
	_ = w.WriteField(FieldTime, at)
	fw, err := w.CreateFormFile(FieldFile, "orders.edi")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(fw, content)
	_ = w.Close()
	return &buf, w.FormDataContentType()
}

// #579: the same file uploaded again is another upload, so the api records it (as a duplicate of
// the first); the hook called again for one upload gives its message.
func TestTheSameFileUploadedAgainIsAnotherMessage(t *testing.T) {
	store := &archive.Memory{}
	api := &fakeAPI{archive: store, byKey: map[string]string{}}
	srv := httptest.NewServer(api)
	defer srv.Close()
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store,
		Intake: &APIIntake{Client: newIntakeClient(t, srv.URL, "test-token")}}
	send := func(body io.Reader, contentType string) string {
		t.Helper()
		w := post(t, hook, "sftpgo", "hook-secret", body, contentType)
		if w.Code != http.StatusOK {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		return w.Body.String()
	}
	first := send(formAt(t, "acme", "/in/orders.edi", "1797048895164265382", "UNB'"))
	if called := send(formAt(t, "acme", "/in/orders.edi", "1797048895164265382", "UNB'")); called != first {
		t.Errorf("the hook called again for one upload: %s, want %s", called, first)
	}
	if again := send(formAt(t, "acme", "/in/orders.edi", "1797048926363427720", "UNB'")); again == first {
		t.Errorf("the same file uploaded again gave the first message, %s", again)
	}
	// A rule loaded before it sent the time: SFTPGo calls once per upload, so each call is one.
	old := send(form(t, "acme", "/in/orders.edi", "UNB'"))
	if again := send(form(t, "acme", "/in/orders.edi", "UNB'")); again == old {
		t.Errorf("without the event's time, the same file uploaded again gave the first message, %s", again)
	}
	if len(api.byKey) != 4 {
		t.Errorf("%d messages, want 4", len(api.byKey))
	}
}

// The time is a number, given once, before the file.
func TestHookRefusesATimeThatIsNotOne(t *testing.T) {
	hook := &Hook{Username: "sftpgo", Password: []byte("s"), Archive: &archive.Memory{}, Intake: &recordingIntake{}}
	for _, at := range []string{"yesterday", "-1", "1e9", "17970488951642653821797", "{{.Timestamp}}"} {
		body, contentType := formAt(t, "acme", "/in/orders.edi", at, "UNB'")
		if w := post(t, hook, "sftpgo", "s", body, contentType); w.Code != http.StatusBadRequest {
			t.Errorf("time %q: status %d, want 400", at, w.Code)
		}
	}
}

// A file the hook did record, its answer lost or its move failed, gives no second message: it
// moves, and the log names the message it has.
func TestSweepFindsTheMessageTheHookRecorded(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	in.before = []recordedBefore{{"msg-hook", "retail", "/in/po-0100.edi", "UNB+UNOA:3+RETAIL'", now.Add(-time.Hour)}}
	report, err := s.Sweep(t.Context())
	if err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("report %+v, %v", report, err)
	}
	if len(in.received) != 0 {
		t.Fatalf("recorded a second time: %+v", in.received)
	}
	if left := fake.in("retail", "/in"); len(left) != 2 {
		t.Fatalf("left in /in: %v, want the file moved", left)
	}
	if !strings.Contains(logs.String(), `"messageId":"msg-hook"`) {
		t.Fatalf("the log does not name the message:\n%s", logs)
	}
}

// The same file uploaded again while the hook failed is a new upload: the message of the earlier
// one, received before this file was written, is not its message.
func TestSweepRecordsAnUploadLikeAnEarlierOne(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	in.before = []recordedBefore{
		{"msg-before", "retail", "/in/po-0100.edi", "UNB+UNOA:3+RETAIL'", now.Add(-2 * time.Hour)},
		{"msg-other-user", "globex", "/in/po-0100.edi", "UNB+UNOA:3+RETAIL'", now},
	}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) || len(in.received) != 1 {
		t.Fatalf("report %+v, %v, %d recorded", report, err, len(in.received))
	}
	// And a third upload of it, later, is another one still.
	first := in.received[0].IdempotencyKey
	fake.files["retail"]["/in/po-0100.edi"] = fakeFile{body: "UNB+UNOA:3+RETAIL'", modified: now.Add(-30 * time.Minute)}
	s.Now = func() time.Time { return now.Add(time.Minute) }
	if _, err := s.Sweep(t.Context()); err != nil || len(in.received) != 2 || in.received[1].IdempotencyKey == first {
		t.Fatalf("the file uploaded again: %v, %d recorded", err, len(in.received))
	}
}

// When the api does not say whether it has the file (too busy to answer, a request it refuses), the
// file is recorded all the same: at worst a duplicate, where waiting for the answer could be for ever.
func TestSweepWhenTheEarlierMessagesCannotBeRead(t *testing.T) {
	for _, lost := range []error{errors.New("intake answered 503"), retry.Later(errors.New("timeout")), ErrRejected} {
		fake, in, s, _ := sweepSetup(t)
		delete(fake.files["retail"], "/in/refused.edi")
		in.lost = lost
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) || len(in.received) != 1 {
			t.Fatalf("%v: %+v, %v", lost, report, err)
		}
	}
}

// A client that keeps the times of its files gives files written months ago: the api, which reads
// every message since the time it is asked about, is not asked about more than a few days.
func TestSweepAsksTheApiAboutAFewDaysAtMost(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	fake.files["retail"] = map[string]fakeFile{"/in": {dir: true},
		"/in/old.edi":    {body: "UNB+OLD'", modified: now.Add(-400 * 24 * time.Hour)},
		"/in/recent.edi": {body: "UNB+RECENT'", modified: now.Add(-time.Hour)}}
	// A message of a year ago for the same file says nothing of this upload.
	in.before = []recordedBefore{{"msg-old", "retail", "/in/old.edi", "UNB+OLD'", now.Add(-365 * 24 * time.Hour)}}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 2}) || len(in.received) != 2 {
		t.Fatalf("report %+v, %v", report, err)
	}
	want := []time.Time{now.Add(-72 * time.Hour), now.Add(-time.Hour)}
	if !slices.EqualFunc(in.asked, want, time.Time.Equal) {
		t.Fatalf("asked since %v, want %v", in.asked, want)
	}
}

// A token the api refuses is the same for every user: the sweep ends at the first file, and the
// files of the other users are not downloaded for nothing. What is refused for one user alone (an
// environment the token does not have) does not stop the others.
func TestSweepEndsWhenTheTokenIsRefused(t *testing.T) {
	for status, downloads := range map[int]int{http.StatusUnauthorized: 1, http.StatusForbidden: 2} {
		fake, _, s, _ := sweepSetup(t)
		for _, user := range s.Users {
			fake.files[user] = map[string]fakeFile{"/in": {dir: true}, "/in/po.edi": {body: "UNB+" + user, modified: now.Add(-time.Hour)}}
		}
		api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
		s.Intake = &APIIntake{Client: newIntakeClient(t, api.URL, "expired")}
		if _, err := s.Sweep(t.Context()); err == nil {
			t.Fatalf("%d: no error", status)
		}
		api.Close()
		n := 0
		for _, c := range fake.calls {
			if strings.HasPrefix(c, "GET /api/v2/user/files ") {
				n++
			}
		}
		if n != downloads {
			t.Errorf("%d: %d files downloaded, want %d", status, n, downloads)
		}
	}
}

// #648: the api refuses the connectors' token, or what their configuration says: the files stay in
// the in folder, and are recorded once the api takes them. Nothing goes to /in/.rejected.
func TestSweepKeepsTheFilesWhileTheIntakeRefusesTheToken(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity} {
		fake, _, s, _ := sweepSetup(t)
		answer := status
		api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case answer != http.StatusCreated:
				w.WriteHeader(answer)
			case r.Method == http.MethodGet:
				_, _ = io.WriteString(w, `{"items":[],"nextCursor":null}`)
			default:
				w.WriteHeader(answer)
				_, _ = io.WriteString(w, `{"id":"msg-1"}`)
			}
		}))
		defer api.Close()
		s.Intake = &APIIntake{Client: newIntakeClient(t, api.URL, "expired")}
		for range 5 {
			report, err := s.Sweep(t.Context())
			report.Unswept = 0 // erp, whose turn does not come when the token is refused
			if err == nil || report != (SweepReport{Failed: 1}) {
				t.Fatalf("%d: report %+v, %v; want the sweep to stop at the first file", status, report, err)
			}
		}
		if left, rejected := fake.in("retail", "/in"), fake.in("retail", RejectedDir); len(left) != 4 || len(rejected) != 0 {
			t.Fatalf("%d: left in /in %v, set aside %v", status, left, rejected)
		}
		answer = http.StatusCreated
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 2}) {
			t.Fatalf("%d: once the token works: %+v, %v", status, report, err)
		}
	}
}

// The files of a user sftpGateway.endpoints does not name stay until it does.
func TestSweepKeepsTheFilesOfAUserWithoutAnEndpoint(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	in := &APIIntake{Client: newIntakeClient(t, "http://127.0.0.1:1", "t"), Endpoints: map[string]string{"erp": "erp-sftp"}}
	s.Intake = in
	if report, err := s.Sweep(t.Context()); !errors.Is(err, ErrUnnamedUser) || report != (SweepReport{Failed: 1}) {
		t.Fatalf("report %+v, %v", report, err)
	}
	if rejected := fake.in("retail", RejectedDir); len(rejected) != 0 {
		t.Fatalf("set aside: %v", rejected)
	}
}

// A file whose time is still to come, as a client with its clock ahead leaves it, is swept once it
// was seen for as long as the others wait.
func TestSweepTakesAFileWrittenInTheFuture(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	clock := now
	s.Now = func() time.Time { return clock }
	fake.files["retail"] = map[string]fakeFile{"/in": {dir: true},
		"/in/po-0300.edi": {body: "UNB+AHEAD'", modified: now.Add(365 * 24 * time.Hour)}}
	for range 2 {
		if _, err := s.Sweep(t.Context()); err != nil || len(in.received) != 0 {
			t.Fatalf("taken after %v: %v", clock.Sub(now), err)
		}
		clock = clock.Add(5 * time.Minute)
	}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("after ten minutes: %+v, %v", report, err)
	}
}

// Files that are never there to download do not take the places of a sweep for ever.
func TestSweepTakesTheOthersBeforeTheFilesThatAreNotThere(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	old := now.Add(-time.Hour)
	fake.files["retail"] = map[string]fakeFile{"/in": {dir: true},
		"/in/a.edi": {body: "gone", modified: old, listed: 400}, "/in/b.edi": {body: "gone", modified: old, listed: 400},
		"/in/c.edi": {body: "UNB+C'", modified: old}}
	s.MaxFiles = 2
	for range 2 {
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(in.received) != 1 || in.received[0].FileName != "c.edi" {
		t.Fatalf("received %+v, want c.edi at the second sweep", in.received)
	}
}

// #682: the next upload of the same name, which replaces the file while the intake answers for it,
// is never moved away unread: it stays for its own hook call, or the next sweep.
func TestSweepLeavesTheUploadThatReplacedAFile(t *testing.T) {
	for _, refused := range []bool{false, true} {
		fake, in, s, _ := sweepSetup(t)
		fake.files["retail"] = map[string]fakeFile{"/in": {dir: true},
			"/in/orders.edi": {body: "UNB+FIRST'", modified: now.Add(-time.Hour)}}
		in.refuse = map[string]bool{"orders.edi": refused}
		fake.whileRead = func(p string) {
			fake.files["retail"][p] = fakeFile{body: "UNB+SECOND'", modified: now.Add(-20 * time.Minute)}
			fake.whileRead = nil
		}
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
		if f := fake.files["retail"]["/in/orders.edi"]; f.body != "UNB+SECOND'" {
			t.Fatalf("refused %v: /in/orders.edi holds %q, want the second upload", refused, f.body)
		}
		in.refuse = nil
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) {
			t.Fatalf("refused %v: the next sweep: %+v, %v", refused, report, err)
		}
		if last := in.received[len(in.received)-1]; string(last.Ref) != sha256Hex("UNB+SECOND'") {
			t.Fatalf("refused %v: the second upload was not recorded", refused)
		}
	}
}

// An empty upload is set aside as the intake refuses it: SFTPGo, which has no first byte of it to
// give, does not keep it in the in folder.
func TestSweepSetsAsideAnEmptyFile(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	fake.files["retail"] = map[string]fakeFile{"/in": {dir: true}, "/in/empty.edi": {modified: now.Add(-time.Hour)}}
	in.refuse = map[string]bool{"empty.edi": true}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Rejected: 1}) {
		t.Fatalf("report %+v, %v", report, err)
	}
}
