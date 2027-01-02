package sftpgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// waiting puts a file in /in/.waiting of retail, as SFTPGo's rule does when its hook call failed.
func waiting(fake *fakeSFTPGo, name, body string, modified time.Time) {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	files := fake.files["retail"]
	files[WaitingDir] = fakeFile{dir: true}
	files[WaitingDir+"/"+name] = fakeFile{body: body, modified: modified}
}

// quiet leaves retail's in folder without the files of sweepSetup.
func quiet(fake *fakeSFTPGo) {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	fake.files["retail"] = map[string]fakeFile{"/in": {dir: true}}
}

// A file the rule put in /in/.waiting is sent with the very key of the hook call that failed, so
// that an upload the hook did record (its answer lost) gives no second message. It does not wait
// for After: SFTPGo has given up on it. It then moves to /in/.processed under the name it has.
func TestSweepSendsAWaitingFileAsTheHookDid(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	quiet(fake)
	waiting(fake, "1797048895164265382-orders.edi", "UNB+1'", now.Add(-time.Second))

	var hooked Upload
	hook := &Hook{Username: "sftpgo", Password: []byte("s"), Archive: s.Archive,
		Intake: intakeFunc(func(_ context.Context, u Upload) (string, error) { hooked = u; return "m", nil })}
	body, contentType := formAt(t, "retail", "/in/orders.edi", "1797048895164265382", "UNB+1'")
	if w := post(t, hook, "sftpgo", "s", body, contentType); w.Code != http.StatusOK {
		t.Fatalf("the hook answers %d", w.Code)
	}

	report, err := s.Sweep(t.Context())
	if err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("report %+v, %v\n%s", report, err, logs)
	}
	if len(in.received) != 1 || in.received[0] != hooked {
		t.Fatalf("the sweeper sent %+v, the hook %+v", in.received, hooked)
	}
	if got := fake.in("retail", ProcessedDir); !slices.Equal(got, []string{"1797048895164265382-orders.edi"}) {
		t.Fatalf("in /in/.processed: %v", got)
	}
	if left := fake.in("retail", WaitingDir); len(left) != 0 {
		t.Fatalf("left in /in/.waiting: %v", left)
	}
}

// #661: a partner that always uploads under one name, while nothing is taken: each file waits under
// a name of its own, and each is recorded, the oldest first.
func TestSweepRecordsEveryFileOfOneName(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	quiet(fake)
	waiting(fake, "1797048895164265382-orders.edi", "UNB+1'", now.Add(-time.Hour))
	waiting(fake, "1797048926363427720-orders.edi", "UNB+2'", now.Add(-30*time.Minute))
	waiting(fake, "1797048999000000000-orders.edi", "UNB+2'", now.Add(-20*time.Minute)) // the same again
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 3}) {
		t.Fatalf("report %+v, %v", report, err)
	}
	var refs []string
	keys := map[string]bool{}
	for _, u := range in.received {
		if u.Path != "/in/orders.edi" || u.FileName != "orders.edi" {
			t.Errorf("sent as %q, %q", u.Path, u.FileName)
		}
		refs = append(refs, string(u.Ref))
		keys[u.IdempotencyKey] = true
	}
	if want := []string{sha256Hex("UNB+1'"), sha256Hex("UNB+2'"), sha256Hex("UNB+2'")}; !slices.Equal(refs, want) {
		t.Errorf("recorded in the order %v, want %v", refs, want)
	}
	if len(keys) != 3 {
		t.Errorf("%d keys for 3 uploads", len(keys))
	}
}

// While the intake is down, a waiting file stays; refused for good or too large, it is set aside.
func TestSweepOfAWaitingFileNotRecorded(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	quiet(fake)
	s.MaxSize = 10
	waiting(fake, "1797048895164265382-orders.edi", "UNB+1'", now)
	waiting(fake, "1797048895164265383-refused.edi", "UNB+2'", now)
	waiting(fake, "1797048895164265384-large.edi", "UNB+1234567890'", now)
	in.down = true
	if _, err := s.Sweep(t.Context()); err == nil {
		t.Fatal("no error while the intake is down")
	}
	if left := fake.in("retail", WaitingDir); !slices.Contains(left, "1797048895164265382-orders.edi") {
		t.Fatalf("left in /in/.waiting while the intake is down: %v", left)
	}
	in.down = false
	if _, err := s.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	rejected := fake.in("retail", RejectedDir)
	slices.Sort(rejected)
	if !slices.Equal(rejected, []string{"1797048895164265383-refused.edi", "1797048895164265384-large.edi"}) {
		t.Errorf("set aside: %v", rejected)
	}
	if got := fake.in("retail", ProcessedDir); !slices.Equal(got, []string{"1797048895164265382-orders.edi"}) {
		t.Errorf("recorded: %v", got)
	}
}

// A name in /in/.waiting that the rule did not write is a file all the same.
func TestSweepTakesAWaitingFileOfAnotherName(t *testing.T) {
	for _, name := range []string{"orders.edi", "2027-orders.edi", "99999999999999999999-orders.edi", "1797048895164265382-", "-1-orders.edi"} {
		fake, in, s, _ := sweepSetup(t)
		quiet(fake)
		waiting(fake, name, "UNB+1'", now.Add(-time.Hour))
		if report, err := s.Sweep(t.Context()); err != nil || report.Recorded != 1 || len(in.received) != 1 {
			t.Errorf("%q: report %+v, %v", name, report, err)
		} else if u := in.received[0]; u.Path != "/in/"+u.FileName || u.IdempotencyKey == "" {
			t.Errorf("%q: sent as %+v", name, u)
		}
		if left := fake.in("retail", WaitingDir); len(left) != 0 {
			t.Errorf("%q: left in /in/.waiting: %v", name, left)
		}
	}
}

// A file a client renamed to a temporary name while the hook failed is not recorded, and is
// reported once after a day, as in the in folder.
func TestSweepReportsATemporaryNameThatWaits(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	s.Log = slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})) // which names the file
	quiet(fake)
	waiting(fake, "1797048895164265382-orders.edi.filepart", "UNB+1'", now.Add(-25*time.Hour))
	for range 2 {
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{}) {
			t.Fatalf("report %+v, %v", report, err)
		}
	}
	if len(in.received) != 0 || strings.Count(logs.String(), `"level":"WARN","msg":"a file has kept a temporary name`) != 1 ||
		!strings.Contains(logs.String(), `"file":"/in/.waiting/1797048895164265382-orders.edi.filepart"`) {
		t.Fatalf("%d recorded, log:\n%s", len(in.received), logs)
	}
}

// #661: nothing looks at the files of a folder a partner made in /in, so the folder is reported,
// once. The folders of the rules are not a partner's.
func TestSweepReportsAFolderInTheInFolder(t *testing.T) {
	fake, _, s, logs := sweepSetup(t)
	s.Log = slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})) // which names the file
	quiet(fake)
	for _, dir := range []string{ProcessedDir, WaitingDir, RejectedDir, "/in/2027-01", WaitingDir + "/1797048895164265382-sub"} {
		fake.files["retail"][dir] = fakeFile{dir: true}
	}
	for range 3 {
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{}) {
			t.Fatalf("report %+v, %v", report, err)
		}
	}
	if n := strings.Count(logs.String(), `"level":"WARN","msg":"a folder in the in folder`); n != 2 || !strings.Contains(logs.String(), `"file":"/in/2027-01"`) ||
		!strings.Contains(logs.String(), `"file":"/in/.waiting/1797048895164265382-sub"`) {
		t.Fatalf("reported %d times, want each of the two once:\n%s", n, logs)
	}
}

// A name the sweeper cannot send (SFTPGo's listing could not write it, or the hook refuses it too) is
// said once, and not skipped in silence; the other names the hook takes, the sweeper takes.
func TestSweepSaysWhichNamesItCannotSend(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	quiet(fake)
	waiting(fake, "1797048895164265382-a\tb.edi", "UNB+1'", now)
	waiting(fake, "1797048895164265383-c\u0085d.edi", "UNB+2'", now)
	waiting(fake, "1797048895164265384-bad\ufffdname.edi", "UNB+3'", now)
	waiting(fake, "1797048895164265385-line\nfeed.edi", "UNB+4'", now)
	for range 2 {
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	var sent []string
	for _, u := range in.received {
		sent = append(sent, u.FileName)
	}
	if !slices.Equal(sent, []string{"a\tb.edi", "c\u0085d.edi"}) {
		t.Errorf("sent %q", sent)
	}
	if n := strings.Count(logs.String(), "whose name the sweeper cannot send"); n != 2 {
		t.Errorf("%d names reported, want each of the two once:\n%s", n, logs)
	}
}

// A move that SFTPGo answers with 404 is done only when the file is gone: the folder it goes to can be
// what is missing.
func TestSweepWhenTheFolderOfTheMoveIsGone(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	quiet(fake)
	waiting(fake, "1797048895164265382-orders.edi", "UNB+1'", now)
	fake.files["retail"][ProcessedDir] = fakeFile{dir: true}
	in := &ledger{}
	s.Intake = &removesProcessed{ledger: in, fake: fake}
	if report, err := s.Sweep(t.Context()); !errors.Is(err, errNotMoved) || report != (SweepReport{Failed: 1}) {
		t.Fatalf("the folder removed meanwhile: %+v, %v", report, err)
	}
	s.Intake = in
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("the next sweep: %+v, %v", report, err)
	}
	if got := fake.in("retail", ProcessedDir); len(got) != 1 || len(in.got) != 1 {
		t.Fatalf("in /in/.processed: %v; %d messages", got, len(in.got))
	}
}

// removesProcessed is an intake during whose call /in/.processed is removed.
type removesProcessed struct {
	*ledger
	fake *fakeSFTPGo
}

func (r *removesProcessed) Receive(ctx context.Context, u Upload) (string, error) {
	r.fake.mu.Lock()
	delete(r.fake.files["retail"], ProcessedDir)
	r.fake.mu.Unlock()
	return r.ledger.Receive(ctx, u)
}

// The rule and the sweeper both make /in/.processed: made by one after the other listed /in, it is
// not a failure of the file.
func TestSweepWhenTheFolderWasMadeMeanwhile(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	quiet(fake)
	waiting(fake, "1797048895164265382-orders.edi", "UNB+1'", now)
	s.Intake = &makesProcessed{recordingIntake: &recordingIntake{}, fake: fake}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("report %+v, %v", report, err)
	}
	if got := fake.in("retail", ProcessedDir); len(got) != 1 {
		t.Fatalf("in /in/.processed: %v", got)
	}
}

// makesProcessed is an intake during whose call the rule makes /in/.processed for another file.
type makesProcessed struct {
	*recordingIntake
	fake *fakeSFTPGo
}

func (m *makesProcessed) Receive(ctx context.Context, u Upload) (string, error) {
	m.fake.mu.Lock()
	m.fake.files["retail"][ProcessedDir] = fakeFile{dir: true}
	m.fake.mu.Unlock()
	return m.recordingIntake.Receive(ctx, u)
}

// accountSetup is sweepSetup with the sweeper's own account: SFTPGo has retail's user, which lets
// no API key act as it, and the account, whose home folder holds the users'.
func accountSetup(t *testing.T, users ...string) (*defended, *recordingIntake, *Sweeper, func(time.Duration), func() string) {
	t.Helper()
	d, in, s, pass, logs := defendedSetup(t, users...)
	d.files = map[string]map[string]fakeFile{"libredi-sweeper": {
		"/retail": {dir: true}, "/retail/in": {dir: true},
		"/retail/in/po-0100.edi": {body: "UNB+RETAIL'", modified: now.Add(-time.Hour)},
	}}
	s.API.Account = "libredi-sweeper"
	return d, in, s, pass, logs.String
}

// #660: with an account of its own, the sweeper never acts as a partner's user, so neither the
// user's addresses, its sessions nor its denied logins stop it, and the defender has nothing to
// count against the connectors.
func TestSweepActsAsItsOwnAccount(t *testing.T) {
	d, in, s, _, logs := accountSetup(t, "retail")
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("report %+v, %v\n%s", report, err, logs())
	}
	u := in.received[0]
	if u.User != "retail" || u.Path != "/in/po-0100.edi" {
		t.Errorf("recorded as %q of %q, want the partner's own path and user", u.Path, u.User)
	}
	if got := d.in("libredi-sweeper", "/retail"+ProcessedDir); len(got) != 1 || !strings.HasSuffix(got[0], "-po-0100.edi") {
		t.Errorf("in retail's /in/.processed: %v", got)
	}
	for _, key := range d.headers {
		if key != "apikeyid.apikeysecret.libredi-sweeper" {
			t.Fatalf("a call acted as %q", key)
		}
	}
	if len(d.tried) != 0 || len(d.events) != 0 {
		t.Fatalf("refused as %v, scored %v", d.tried, d.events)
	}
}

// Users without a folder (a partner being onboarded) stop nobody: each is reported once, counted,
// and swept as soon as its folder is there. SFTPGo refuses nothing, so the sweeper waits for none.
func TestSweepWithItsAccountOfUsersWithoutAFolder(t *testing.T) {
	d, in, s, pass, logs := accountSetup(t, "acme", "globex", "initech", "retail", "umbrella")
	for range 3 {
		report, err := s.Sweep(t.Context())
		if err != nil || report.Unswept != 4 {
			t.Fatalf("report %+v, %v", report, err)
		}
		pass(5 * time.Minute)
	}
	if len(in.received) != 1 || d.bans != 0 || len(d.tried) != 0 {
		t.Fatalf("%d recorded, %d bans, refused as %v", len(in.received), d.bans, d.tried)
	}
	for _, user := range []string{"acme", "globex", "initech", "umbrella"} {
		if n := strings.Count(logs(), `"user":"`+user+`"`); n != 1 {
			t.Errorf("%s is logged %d times, want once:\n%s", user, n, logs())
		}
	}
	d.fakeSFTPGo.mu.Lock()
	d.files["libredi-sweeper"]["/acme"] = fakeFile{dir: true}
	d.files["libredi-sweeper"]["/acme/in"] = fakeFile{dir: true}
	d.fakeSFTPGo.mu.Unlock()
	if report, err := s.Sweep(t.Context()); err != nil || report.Unswept != 3 {
		t.Fatalf("once acme has its folder: %+v, %v", report, err)
	}
}

// An account SFTPGo refuses (not made yet, disabled) is the same for every user: one call, then
// none before the defender has forgotten it, and every user counted.
func TestSweepWhenItsAccountIsRefused(t *testing.T) {
	d, in, s, pass, _ := accountSetup(t, "erp", "globex", "retail")
	account := d.files["libredi-sweeper"]
	d.remove("libredi-sweeper")
	for range 48 {
		report, err := s.Sweep(t.Context())
		if report.Unswept != 3 {
			t.Fatalf("report %+v, %v", report, err)
		}
		if err != nil && refusalOf(err) != accountRefused {
			t.Fatalf("got %v, want the refused account", err)
		}
		pass(5 * time.Minute)
	}
	if d.bans != 0 || len(d.tried) < 2 {
		t.Fatalf("%d bans, %d calls refused in four hours", d.bans, len(d.tried))
	}
	d.files["libredi-sweeper"] = account
	pass(12 * time.Minute)
	if _, err := s.Sweep(t.Context()); err != nil || len(in.received) != 1 {
		t.Fatalf("once the account is there: %v, %d recorded", err, len(in.received))
	}
}

// A gateway at its cap of connections refuses the sweeper whatever the user: it stops there, one
// call, and tries again at the next sweep.
func TestSweepStopsWhenTheGatewayIsFull(t *testing.T) {
	_, in, s, _, _ := accountSetup(t, "erp", "globex", "retail")
	calls := 0
	full := true
	fake := s.API.URL
	front := serve(t, func(w http.ResponseWriter, r *http.Request) {
		if full {
			calls++
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"you are not allowed to connect","message":"Forbidden"}`))
			return
		}
		http.Redirect(w, r, fake+r.URL.RequestURI(), http.StatusTemporaryRedirect)
	})
	s.API.URL, s.API.Client = front, http.DefaultClient
	report, err := s.Sweep(t.Context())
	if err == nil || refusalOf(err) != gatewayFull || calls != 1 || report.Unswept != 3 {
		t.Fatalf("full: %+v, %v after %d calls", report, err, calls)
	}
	full = false
	if _, err := s.Sweep(t.Context()); err != nil || len(in.received) != 1 {
		t.Fatalf("with room again: %v, %d recorded", err, len(in.received))
	}
}

// What SFTPGo says of a file is not a refusal of the caller, whatever the name it quotes: only the
// whole text of each of its refusals is.
func TestRefusalInReadsTheWholeAnswer(t *testing.T) {
	answer := func(text string) []byte {
		body, err := json.Marshal(map[string]string{"error": text, "message": "Forbidden"})
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	for text, r := range refusals {
		if got := refusalIn(r.status, answer(strings.ToUpper(text[:1])+text[1:])); got != r.refusal {
			t.Errorf("%q: %v, want %v", text, got, r.refusal)
		}
		for _, status := range []int{http.StatusBadRequest, http.StatusForbidden, http.StatusInternalServerError} {
			quoted := fmt.Sprintf("unable to read file %q: permission denied", "/retail/in/.waiting/1-"+text+".edi")
			if got := refusalIn(status, answer(quoted)); got != notRefused {
				t.Errorf("%d for a file named after %q: %v, want no refusal", status, text, got)
			}
		}
	}
	if got := refusalIn(http.StatusUnauthorized, answer("the user associated with the provided api key cannot be authenticated")); got != userRefused {
		t.Errorf("a refused user: %v", got)
	}
}

// stuckAPI is an api whose calls end by a timeout, as when it hangs, for the users it names, or all.
type stuckAPI struct {
	recordingIntake
	users map[string]bool
	calls atomic.Int64
}

func (a *stuckAPI) Receive(ctx context.Context, u Upload) (string, error) {
	if a.users == nil || a.users[u.User] {
		a.calls.Add(1)
		return "", retry.Later(errors.New("context deadline exceeded"))
	}
	return a.recordingIntake.Receive(ctx, u)
}

// manyUsers is a gateway with n users, each with files that wait.
func manyUsers(t *testing.T, n int, files func(i int) int) (*fakeSFTPGo, *Sweeper, *bytes.Buffer) {
	t.Helper()
	tree := map[string]fakeFile{}
	var users []string
	for i := range n {
		user := fmt.Sprintf("u%03d", i)
		users = append(users, user)
		for _, dir := range []string{"", InDir, WaitingDir, ProcessedDir} {
			tree["/"+user+dir] = fakeFile{dir: true}
		}
		for f := range files(i) {
			tree[fmt.Sprintf("/%s%s/%d-%s.edi", user, WaitingDir, 1797048895164265382+f, "orders")] =
				fakeFile{body: fmt.Sprintf("UNB+%s+%d'", user, f), modified: now}
		}
	}
	fake := &fakeSFTPGo{key: "id.secret", files: map[string]map[string]fakeFile{"libredi-sweeper": tree}}
	var logs bytes.Buffer
	return fake, &Sweeper{PerMinute: unpaced, API: &API{URL: serve(t, fake.ServeHTTP), Key: []byte("id.secret"), Account: "libredi-sweeper"},
		Users: users, Archive: &archive.Memory{}, Log: slog.New(slog.NewJSONHandler(&logs, nil)), Now: func() time.Time { return now }}, &logs
}

// When the intake hangs, every call ends by its timeout: the sweep does not go through 500 users for
// that, a minute each. Once it answers again, every file is sent.
func TestSweepStopsWhenTheIntakeFailsForEveryUser(t *testing.T) {
	_, s, logs := manyUsers(t, 500, func(int) int { return 1 })
	in := &stuckAPI{}
	s.Intake = in
	report, err := s.Sweep(t.Context())
	if err == nil || in.calls.Load() > 3+4 {
		t.Fatalf("%+v, %v after %d calls, want the sweep to stop after a few", report, err, in.calls.Load())
	}
	if n := strings.Count(logs.String(), "fails for every user"); n != 1 {
		t.Errorf("said %d times, want once", n)
	}
	in.users = map[string]bool{}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 500}) {
		t.Fatalf("once it answers: %+v, %v", report, err)
	}
}

// A few users whose files always fail as if the intake hung do not keep the sweep from the others.
func TestSweepGoesThroughTheOthersWhenAFewAlwaysFail(t *testing.T) {
	_, s, _ := manyUsers(t, 50, func(int) int { return 1 })
	in := &stuckAPI{users: map[string]bool{"u000": true, "u001": true, "u002": true, "u003": true, "u004": true}}
	s.Intake = in
	for range 3 {
		_, _ = s.Sweep(t.Context())
	}
	if len(in.received) != 45 {
		t.Fatalf("%d files of the 45 other users recorded", len(in.received))
	}
}

// The files of a user with many go in turns with those of the others, in their own order: another's only
// file does not wait for the thousand before it.
func TestSweepGivesEachUserItsTurn(t *testing.T) {
	fake, s, _ := manyUsers(t, 10, func(i int) int {
		if i == 0 {
			return 1500
		}
		return 1
	})
	in := &recordingIntake{}
	s.Intake, s.MaxFiles, s.Parallel = in, 1000, 2
	report, err := s.Sweep(t.Context())
	if err != nil || report != (SweepReport{Recorded: 1009, More: true}) {
		t.Fatalf("report %+v, %v", report, err)
	}
	if files, _ := s.Backlog(); files != 500 {
		t.Errorf("%d files left, want 500", files)
	}
	last, next := 0, 0
	for i, u := range in.received {
		if u.User != "u000" {
			last = i
			continue
		}
		if want := sha256Hex(fmt.Sprintf("UNB+u000+%d'", next)); string(u.Ref) != want {
			t.Fatalf("file %d of u000 is not in its order", next)
		}
		next++
	}
	if last > 200 {
		t.Errorf("the last of the other users' files is the %dth sent", last)
	}
	// What follows is about that user only: the others, with nothing left, are not listed again.
	lists := func() (n int) {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		for _, c := range fake.calls {
			if strings.HasPrefix(c, "GET /api/v2/user/dirs ") {
				n++
			}
		}
		return n
	}
	before := lists()
	if report, err := s.Continue(t.Context()); err != nil || report != (SweepReport{Recorded: 500}) {
		t.Fatalf("the second sweep: %+v, %v", report, err)
	}
	if n := lists() - before; n != 2 {
		t.Errorf("%d listings to go on with one user, want its two folders", n)
	}
	if report, err := s.Continue(t.Context()); err != nil || report != (SweepReport{}) || lists() != before+2 {
		t.Errorf("with nothing left to go on with: %+v, %v", report, err)
	}
	if files, oldest := s.Backlog(); files != 0 || oldest != 0 {
		t.Errorf("backlog %d, %v at the end", files, oldest)
	}
}

// The backlog counts what waits, whatever the reason: a quota, a file left alone.
func TestSweepBacklog(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	quiet(fake)
	hour := now.Add(-time.Hour).UnixNano()
	waiting(fake, fmt.Sprintf("%d-a.edi", hour), "UNB+1'", now)
	waiting(fake, fmt.Sprintf("%d-b.edi", hour+int64(time.Minute)), "UNB+2'", now)
	in.wait = 2 * time.Hour
	for range 2 {
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
		if files, oldest := s.Backlog(); files != 2 || oldest.Round(time.Second) != time.Hour {
			t.Fatalf("at its quota: %d files, %v", files, oldest)
		}
	}
	in.wait = 0
	s.Now = func() time.Time { return now.Add(3 * time.Hour) }
	fake.moveStatus = http.StatusInternalServerError
	for range 5 {
		_, _ = s.Sweep(t.Context())
	}
	if files, oldest := s.Backlog(); files != 2 || oldest.Round(time.Second) != 4*time.Hour {
		t.Fatalf("left alone: %d files, %v", files, oldest)
	}
}

// The age of the backlog is that of the oldest file that still waits, not of one sent since.
func TestSweepBacklogForgetsWhatWasSent(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	quiet(fake)
	for i, name := range []string{"sent.edi", "stays.edi", "sent-too.edi"} {
		waiting(fake, fmt.Sprintf("%d-%s", now.Add(time.Duration(i-3)*time.Hour).UnixNano(), name), "UNB+"+name, now)
	}
	stuck := WaitingDir + fmt.Sprintf("/%d-stays.edi", now.Add(-2*time.Hour).UnixNano())
	fake.failGet = map[string]bool{stuck: true}
	if report, _ := s.Sweep(t.Context()); report != (SweepReport{Recorded: 2, Failed: 1}) || len(in.received) != 2 {
		t.Fatalf("report %+v", report)
	}
	if files, oldest := s.Backlog(); files != 1 || oldest != 2*time.Hour {
		t.Errorf("%d files, the oldest of %v; want the one of two hours ago", files, oldest)
	}
}

// One user whose folder SFTPGo cannot give whole is that user's failure: a few of them, met first, do
// not end the sweep of the others. SFTPGo giving no answer at all is everybody's.
func TestSweepTellsTheFailureOfAFolderFromThatOfTheGateway(t *testing.T) {
	fake, s, _ := manyUsers(t, 30, func(int) int { return 1 })
	s.Intake = &ledger{}
	s.API.URL = serve(t, func(w http.ResponseWriter, r *http.Request) {
		for _, user := range []string{"u000", "u001", "u002", "u003", "u004"} {
			if r.URL.Query().Get("path") == "/"+user+WaitingDir {
				_, _ = io.WriteString(w, `[{"name":"1-a.edi","size":3,"mode":420,`) // then cut
				w.(http.Flusher).Flush()
				panic(http.ErrAbortHandler)
			}
		}
		fake.ServeHTTP(w, r)
	})
	report, err := s.Sweep(t.Context())
	if err == nil || report.Recorded != 25 {
		t.Fatalf("five folders that cannot be read: %+v, %v; want the files of the 25 others", report, err)
	}

	var calls atomic.Int64
	s.API.URL = serve(t, func(http.ResponseWriter, *http.Request) {
		calls.Add(1)
		panic(http.ErrAbortHandler)
	})
	if _, err := s.Sweep(t.Context()); !errors.As(err, &Silent{}) || calls.Load() > 2*(maxFailing+4) {
		t.Fatalf("a gateway that does not answer: %v after %d calls", err, calls.Load())
	}
}

// A file of /in replaced since the listing, by another of the same size, is another upload, whose hook
// call may be running: it is left for a later sweep.
func TestSweepLeavesAFileReplacedSinceTheListing(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	quiet(fake)
	old := now.Add(-time.Hour)
	fake.files["retail"]["/in/a.edi"] = fakeFile{body: "UNB+1'", modified: old}
	fake.files["retail"]["/in/b.edi"] = fakeFile{body: "UNB+2'", modified: old.Add(time.Minute)}
	in.after = func(int) { // the other file is replaced while this one is sent
		fake.mu.Lock()
		fake.files["retail"]["/in/b.edi"] = fakeFile{body: "UNB+3'", modified: now}
		fake.mu.Unlock()
	}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) || len(in.received) != 1 {
		t.Fatalf("report %+v, %v, %d recorded", report, err, len(in.received))
	}
	if left := fake.in("retail", InDir); !slices.Equal(left, []string{"b.edi"}) {
		t.Errorf("left in /in: %v", left)
	}
}

// Of any number of files, the sweep holds MaxFiles and sends the oldest.
func TestFirstOfKeepsTheOldest(t *testing.T) {
	h := firstOf{max: 100}
	order := rand.Perm(10_000)
	for _, i := range order {
		h.add(left{at: now.Add(time.Duration(i) * time.Second), upload: "a", tries: tries{failed: i % 2}})
	}
	files := h.sorted()
	if len(files) != 100 || cap(h.files) > 256 || h.others.files != 9_900 || !h.others.oldest.Equal(now.Add(time.Second)) {
		t.Fatalf("%d files, room for %d", len(files), cap(h.files))
	}
	for i, f := range files {
		if want := now.Add(time.Duration(2*i) * time.Second); !f.at.Equal(want) || f.failed != 0 {
			t.Fatalf("file %d is of %v, failed %d times; want %v, 0", i, f.at, f.failed, want)
		}
	}
}

// A folder of files over what one listing used to hold (16 MiB) is swept like another, and the odd ones
// take a bounded number of lines in the log.
func TestSweepOfAFolderOfAnySize(t *testing.T) {
	const n = 100_000
	listing := func(w io.Writer) {
		_, _ = io.WriteString(w, "[")
		for i := range n {
			if i > 0 {
				_, _ = io.WriteString(w, ",")
			}
			name := fmt.Sprintf("%d-orders-of-the-day-%s.edi", 1797048895164265382+n-i, strings.Repeat("x", 60))
			if i%100 == 0 {
				name = fmt.Sprintf("%d-orders-%d.tmp", 1797048895164265382+n-i, i)
			}
			_, _ = fmt.Fprintf(w, `{"name":%q,"size":5,"mode":420,"last_modified":"2026-12-01T00:00:00Z"}`, name)
		}
		_, _ = io.WriteString(w, "]")
	}
	var mu sync.Mutex
	opened := []string{}
	url := serve(t, func(w http.ResponseWriter, r *http.Request) {
		file := r.URL.Query().Get("path")
		switch {
		case r.Method == http.MethodPost:
		case strings.HasSuffix(r.URL.Path, "/files"):
			mu.Lock()
			opened = append(opened, path.Base(file))
			mu.Unlock()
			_, _ = io.WriteString(w, "UNB+'")
		case file == "/busy"+WaitingDir:
			listing(w)
		default:
			_, _ = io.WriteString(w, `[{"name":".waiting","mode":2147484141},{"name":".processed","mode":2147484141}]`)
		}
	})
	var logs bytes.Buffer
	in := &ledger{}
	s := &Sweeper{PerMinute: unpaced, API: &API{URL: url, Key: []byte("id.key"), Account: "a"}, Users: []string{"busy"}, MaxFiles: 50,
		Intake: in, Archive: &archive.Memory{}, Log: slog.New(slog.NewJSONHandler(&logs, nil)), Now: func() time.Time { return now }}
	for range 2 {
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 50, More: true}) {
			t.Fatalf("report %+v, %v", report, err)
		}
	}
	if !slices.IsSorted(opened[:50]) || !strings.HasPrefix(opened[0], "1797048895164265383-") {
		t.Errorf("the first sent are %v...", opened[:2])
	}
	if lines := strings.Count(logs.String(), "has kept a temporary name"); lines != maxReported {
		t.Errorf("%d lines for 1,000 odd files over two sweeps, want %d", lines, maxReported)
	}
	if n := strings.Count(logs.String(), `"others":950`); n != 1 {
		t.Errorf("the others are counted %d times, want once", n)
	}
}

// A user's name is one folder of the account's home: a name that is a path reaches nothing.
func TestAPIWithAnAccountRefusesANameThatIsAPath(t *testing.T) {
	called := false
	url := serve(t, func(w http.ResponseWriter, _ *http.Request) { called = true })
	api := &API{URL: url, Key: []byte("id.key"), Account: "libredi-sweeper"}
	for _, user := range []string{"", ".", "..", "../globex", "a/b", "a\\b", "a\x00"} {
		if _, err := listed(t.Context(), api, user, InDir); err == nil {
			t.Errorf("user %q: no error", user)
		}
	}
	if called {
		t.Error("SFTPGo was called")
	}
}

// The wait the intake asks for is kept for its user: a sweep's error carries none, which its caller
// would take for the wait of every user.
func TestSweepWaitsForTheUserTheIntakeAskedToWait(t *testing.T) {
	_, _, s, _, _ := accountSetup(t, "globex", "retail")
	d, in := s.API, &quotaOf{user: "globex", wait: 12 * time.Hour}
	s.Intake = in
	clock := now
	s.Now = func() time.Time { return clock }
	putIn := func(user, name string) {
		t.Helper()
		in.fake.mu.Lock()
		defer in.fake.mu.Unlock()
		files := in.fake.files[d.Account]
		files["/"+user], files["/"+user+"/in"] = fakeFile{dir: true}, fakeFile{dir: true}
		files["/"+user+"/in/"+name] = fakeFile{body: "UNB+" + name, modified: clock.Add(-time.Hour)}
	}
	in.fake = &fakeSFTPGo{key: "apikeyid.apikeysecret", files: map[string]map[string]fakeFile{d.Account: {}}}
	d.URL = serve(t, in.fake.ServeHTTP)
	putIn("globex", "a.edi")
	for i := range 3 {
		putIn("retail", fmt.Sprintf("po-%d.edi", i))
		report, err := s.Sweep(t.Context())
		if wait := retry.Wait(err, time.Second); wait != time.Second {
			t.Fatalf("sweep %d: its error asks every user to wait %v: %v", i, wait, err)
		}
		if report.Recorded != 1 {
			t.Fatalf("sweep %d: %+v, %v; want retail's file recorded", i, report, err)
		}
		clock = clock.Add(5 * time.Minute)
	}
	if in.asked != 1 {
		t.Errorf("globex's file was sent %d times while it had to wait", in.asked)
	}
}

// quotaOf is an intake at the quota of one user (429), which takes the files of the others.
type quotaOf struct {
	recordingIntake
	fake  *fakeSFTPGo
	user  string
	wait  time.Duration
	asked int
}

func (q *quotaOf) Receive(ctx context.Context, u Upload) (string, error) {
	if u.User == q.user {
		q.asked++
		return "", retry.After(errors.New("intake answered 429"), q.wait)
	}
	return q.recordingIntake.Receive(ctx, u)
}

// Two replicas that sweep at once (a lease lost in the middle of a sweep) make one message of each
// file, and both end without an error.
func TestTwoSweepersAtOnceRecordAFileOnce(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	quiet(fake)
	for _, name := range []string{"1797048895164265382-a.edi", "1797048895164265383-b.edi", "1797048895164265384-c.edi"} {
		waiting(fake, name, "UNB+"+name, now)
	}
	in := &byKey{messages: map[string]bool{}}
	s.Intake, s.Archive = in, &archive.Memory{}
	other := &Sweeper{PerMinute: unpaced, API: s.API, Users: s.Users, Intake: in, Archive: s.Archive, Log: s.Log, Now: s.Now}
	done := make(chan error, 2)
	for _, sweeper := range []*Sweeper{s, other} {
		go func() { _, err := sweeper.Sweep(t.Context()); done <- err }()
	}
	for range 2 {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	if len(in.messages) != 3 || len(fake.in("retail", ProcessedDir)) != 3 || len(fake.in("retail", WaitingDir)) != 0 {
		t.Fatalf("%d messages, %v processed, %v waiting", len(in.messages), fake.in("retail", ProcessedDir), fake.in("retail", WaitingDir))
	}
}

// byKey is an api that keeps one message for each idempotency key.
type byKey struct {
	mu       sync.Mutex
	messages map[string]bool
}

func (b *byKey) Receive(_ context.Context, u Upload) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.messages[u.IdempotencyKey] = true
	return u.IdempotencyKey, nil
}

func (b *byKey) Recorded(context.Context, Upload, time.Time, func(string) bool) (string, error) {
	return "", nil
}

// serve runs h for the test and returns its URL.
func serve(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv.URL
}

// listed is a whole listing of a folder of user.
func listed(ctx context.Context, a *API, user, dir string) ([]Entry, error) {
	var entries []Entry
	err := a.Walk(ctx, user, dir, func(e Entry) bool {
		entries = append(entries, e)
		return true
	})
	return entries, err
}

// history is an api that answers Recorded from the messages it was given, the newest first.
type history struct {
	keys []string
	of   []Upload
}

func (h *history) Receive(_ context.Context, u Upload) (string, error) {
	i := slices.Index(h.keys, u.IdempotencyKey)
	if i < 0 {
		h.keys, h.of, i = append(h.keys, u.IdempotencyKey), append(h.of, u), len(h.keys)
	}
	return fmt.Sprintf("m-%d", i), nil
}

func (h *history) Recorded(_ context.Context, u Upload, _ time.Time, not func(string) bool) (string, error) {
	for i, r := range slices.Backward(h.of) {
		if id := fmt.Sprintf("m-%d", i); r.User == u.User && r.Path == u.Path && r.Ref == u.Ref && !not(id) {
			return id, nil
		}
	}
	return "", nil
}

// A file uploaded twice while nothing was taken, the second time left in /in by a gateway that stopped
// before its hook call: the message of the first, which the sweeper has just recorded, is not the
// second's. One the hook did record, which could not be moved, still finds its own.
func TestSweepGivesEachOfTwoUploadsAlikeItsMessage(t *testing.T) {
	for _, hooked := range []bool{false, true} {
		fake, _, s, logs := sweepSetup(t)
		quiet(fake)
		in := &history{}
		s.Intake = in
		written := now.Add(-time.Hour)
		if hooked {
			// Recorded by the hook, whose key is of the event, not of the time the file has.
			u := Upload{User: "retail", Path: "/in/orders.edi", FileName: "orders.edi", Ref: archive.Ref(sha256Hex("UNB+1'")), IdempotencyKey: "of the hook"}
			if _, err := in.Receive(t.Context(), u); err != nil {
				t.Fatal(err)
			}
		}
		first := written.Add(-time.Minute)
		waiting(fake, fmt.Sprintf("%d-orders.edi", first.UnixNano()), "UNB+1'", first)
		fake.files["retail"]["/in/orders.edi"] = fakeFile{body: "UNB+1'", modified: written}
		for range 2 {
			if _, err := s.Sweep(t.Context()); err != nil {
				t.Fatal(err)
			}
		}
		if len(in.keys) != 2 {
			t.Errorf("recorded by the hook before: %v; %d messages of 2 uploads\n%s", hooked, len(in.keys), logs)
		}
		if left := append(fake.in("retail", WaitingDir), fake.in("retail", InDir)...); slices.Contains(left, "orders.edi") || len(fake.in("retail", ProcessedDir)) != 2 {
			t.Errorf("recorded by the hook before: %v; left %v, taken %v", hooked, left, fake.in("retail", ProcessedDir))
		}
	}
}

// unpaced is a PerMinute that holds no test back.
const unpaced = 10_000_000

// After a burst, the requests of the sweeper to the api are spread over the minute: what waits after an
// outage leaves the api's requests to the files that come. Asking whether it has a file is one of them.
func TestSweepLeavesTheApiToTheFilesThatCome(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	quiet(fake)
	s.PerMinute = 1
	for i := range paceBurst {
		fake.files["retail"][fmt.Sprintf("/in/%d.edi", i)] = fakeFile{body: fmt.Sprintf("UNB+%d'", i), modified: now.Add(-time.Hour)}
	}
	requests := func() int {
		in.mu.Lock()
		defer in.mu.Unlock()
		return len(in.received) + len(in.asked)
	}
	ctx, cancel := context.WithCancel(t.Context())
	over := make(chan struct{})
	go func() { _, _ = s.Sweep(ctx); close(over) }()
	within(t, 30*time.Second, "a burst", func() bool { return requests() >= paceBurst })
	time.Sleep(200 * time.Millisecond) // the next one is a minute away
	cancel()
	<-over
	if got := requests(); got != paceBurst {
		t.Errorf("%d requests at once, want the %d of a burst", got, paceBurst)
	}
}

func TestPaceSpreadsTheRequestsAfterABurst(t *testing.T) {
	var p pace
	const each = 5 * time.Millisecond
	took := func(n int) time.Duration {
		began := time.Now()
		for range n {
			if err := p.turn(t.Context(), int(time.Minute/each)); err != nil {
				t.Fatal(err)
			}
		}
		return time.Since(began)
	}
	if got := took(paceBurst + 40); got < 39*each {
		t.Errorf("%d requests in %v, want 40 of them %v apart", paceBurst+40, got, each)
	}
	time.Sleep((paceBurst + 20) * each) // as long as it stays quiet, a burst is all that is saved
	if got := took(paceBurst + 20); got < 19*each {
		t.Errorf("after a rest, %d requests in %v, want 20 of them %v apart", paceBurst+20, got, each)
	}
}
