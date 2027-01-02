package sftpgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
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

// A user's name is one folder of the account's home: a name that is a path reaches nothing.
func TestAPIWithAnAccountRefusesANameThatIsAPath(t *testing.T) {
	called := false
	url := serve(t, func(w http.ResponseWriter, _ *http.Request) { called = true })
	api := &API{URL: url, Key: []byte("id.key"), Account: "libredi-sweeper"}
	for _, user := range []string{"", ".", "..", "../globex", "a/b", "a\\b", "a\x00"} {
		if _, err := api.List(t.Context(), user, InDir); err == nil {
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
	other := &Sweeper{API: s.API, Users: s.Users, Intake: in, Archive: s.Archive, Log: s.Log, Now: s.Now}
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

func (b *byKey) Recorded(context.Context, Upload, time.Time) (string, error) { return "", nil }

// serve runs h for the test and returns its URL.
func serve(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv.URL
}
