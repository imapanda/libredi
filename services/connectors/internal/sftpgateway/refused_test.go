package sftpgateway

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// defended puts SFTPGo's defender in front of fakeSFTPGo, as v2.8.0 has it with the settings of
// compose.yaml: a call as a user it does not have scores 6 (the event is counted twice), a bad key
// 1; 10 within 10 minutes bans the address for 30 minutes, and each call while it is banned adds
// 15 minutes to the ban.
type defended struct {
	*fakeSFTPGo
	now func() time.Time

	mu          sync.Mutex
	events      []scored
	until       time.Time
	bans        int
	whileBanned int
	tried       []string // the users refused, in order
}

type scored struct {
	at    time.Time
	score int
}

func (d *defended) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	defer d.mu.Unlock()
	refuse := func(status int, text string) {
		w.WriteHeader(status)
		_, _ = fmt.Fprintf(w, `{"error":%q,"message":""}`, text)
	}
	if d.now().Before(d.until) {
		d.whileBanned++
		d.until = d.until.Add(15 * time.Minute)
		refuse(http.StatusForbidden, "your IP address is blocked")
		return
	}
	score := func(n int) {
		d.events = append(slices.DeleteFunc(d.events, func(e scored) bool { return !e.at.Add(10 * time.Minute).After(d.now()) }),
			scored{d.now(), n})
		total := 0
		for _, e := range d.events {
			total += e.score
		}
		if total >= 10 {
			d.bans, d.until, d.events = d.bans+1, d.now().Add(30*time.Minute), nil
		}
	}
	user, ok := strings.CutPrefix(r.Header.Get("X-SFTPGO-API-KEY"), d.key+".")
	if !ok {
		score(1)
		refuse(http.StatusUnauthorized, "the provided api key cannot be authenticated")
		return
	}
	d.fakeSFTPGo.mu.Lock()
	known := d.files[user] != nil
	d.fakeSFTPGo.mu.Unlock()
	if !known {
		d.tried = append(d.tried, user)
		score(6)
		refuse(http.StatusUnauthorized, "the user associated with the provided api key cannot be authenticated")
		return
	}
	d.fakeSFTPGo.ServeHTTP(w, r)
}

func (d *defended) create(user string) {
	d.fakeSFTPGo.mu.Lock()
	defer d.fakeSFTPGo.mu.Unlock()
	d.files[user] = map[string]fakeFile{"/in": {dir: true}}
}

func (d *defended) remove(user string) {
	d.fakeSFTPGo.mu.Lock()
	defer d.fakeSFTPGo.mu.Unlock()
	delete(d.files, user)
}

func (d *defended) leave(user, name, content string) {
	d.fakeSFTPGo.mu.Lock()
	defer d.fakeSFTPGo.mu.Unlock()
	d.files[user]["/in/"+name] = fakeFile{body: content, modified: d.now().Add(-time.Hour)}
}

// defendedSetup is sweepSetup behind the defender, with a clock the test moves and the users given.
func defendedSetup(t *testing.T, users ...string) (*defended, *recordingIntake, *Sweeper, func(time.Duration), fmt.Stringer) {
	t.Helper()
	fake, in, s, logs := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	clock := now
	d := &defended{fakeSFTPGo: fake, now: func() time.Time { return clock }}
	srv := httptest.NewServer(d)
	t.Cleanup(srv.Close)
	s.API.URL, s.Now, s.Users = srv.URL, d.now, users
	return d, in, s, func(by time.Duration) { clock = clock.Add(by) }, logs
}

// #646: users SFTPGo does not have (partners being onboarded) never get the sweeper's address
// banned, whatever their number, and the other users are swept at every sweep meanwhile.
func TestSweepIsNotBannedForUsersTheGatewayDoesNotHave(t *testing.T) {
	d, in, s, pass, logs := defendedSetup(t, "acme", "globex", "initech", "retail", "umbrella")
	if _, err := s.Sweep(t.Context()); err != nil { // the files sweepSetup left
		t.Fatal(err)
	}
	recorded := 0
	for i := range 48 { // four hours of sweeps
		pass(5 * time.Minute)
		if i == 24 {
			recorded = len(in.received)
		}
		if i > 24 { // every user was tried at least once
			d.leave("retail", fmt.Sprintf("po-%d.edi", i), fmt.Sprintf("UNB+%d'", i))
			recorded++
		}
		report, err := s.Sweep(t.Context())
		if err != nil {
			t.Fatalf("sweep %d: %v", i, err)
		}
		// The users nobody was asked about yet wait for their turn, 11 minutes after a refusal.
		if i > 24 && report.Unswept != 4 {
			t.Fatalf("sweep %d: %+v; want the 4 users the gateway does not have", i, report)
		}
		if i > 24 && len(in.received) != recorded {
			t.Fatalf("sweep %d: retail's file was not recorded (%d of %d)", i, len(in.received), recorded)
		}
	}
	if d.bans != 0 {
		t.Fatalf("banned %d times; refused as %v", d.bans, d.tried)
	}
	for _, user := range []string{"acme", "globex", "initech", "umbrella"} {
		if n := count(d.tried, user); n < 2 {
			t.Errorf("%s was tried %d times in four hours", user, n)
		}
		if n := strings.Count(logs.String(), `"user":"`+user+`"`); n != 1 {
			t.Errorf("%s is logged %d times, want once", user, n)
		}
	}
}

func count(list []string, v string) int {
	n := 0
	for _, x := range list {
		if x == v {
			n++
		}
	}
	return n
}

// A user created in SFTPGo after the connectors started is swept from then on.
func TestSweepTakesAUserCreatedLater(t *testing.T) {
	d, in, s, pass, logs := defendedSetup(t, "globex", "retail")
	if report, err := s.Sweep(t.Context()); err != nil || report.Unswept != 2 {
		t.Fatalf("first sweep: %+v, %v; want retail waiting after globex's refusal", report, err)
	}
	d.create("globex")
	d.leave("globex", "po-7.edi", "UNB+GLOBEX'")
	pass(12 * time.Minute)
	report, err := s.Sweep(t.Context())
	if err != nil || report.Unswept != 0 {
		t.Fatalf("once created: %+v, %v", report, err)
	}
	if !slices.ContainsFunc(in.received, func(u Upload) bool { return u.User == "globex" }) {
		t.Fatalf("globex's file was not recorded: %+v", in.received)
	}
	if !strings.Contains(logs.String(), "lets the sweeper look at the user again") {
		t.Errorf("nothing says that globex is swept now:\n%s", logs)
	}
}

// A user removed from SFTPGo first, while the configuration still names it, is not called at every
// sweep any more: one refusal, then one each time its turn comes.
func TestSweepStopsCallingAsAUserRemoved(t *testing.T) {
	d, _, s, pass, _ := defendedSetup(t, "erp", "retail")
	for i := range 12 {
		if i == 2 {
			d.remove("erp")
		}
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatalf("sweep %d: %v", i, err)
		}
		pass(5 * time.Minute)
	}
	if d.bans != 0 || len(d.tried) > 5 {
		t.Fatalf("banned %d times, refused %d times", d.bans, len(d.tried))
	}
}

// Banned all the same (the address shared with others, a lower threshold), the sweeper stops at
// once and stays away until the ban is over: each call while banned would make it longer.
func TestSweepWaitsForTheEndOfABan(t *testing.T) {
	d, in, s, pass, logs := defendedSetup(t, "erp", "retail")
	d.until = now.Add(30 * time.Minute)
	report, err := s.Sweep(t.Context())
	if err == nil || refusalOf(err) != addressBanned || report.Unswept != 2 {
		t.Fatalf("banned: %+v, %v", report, err)
	}
	for range 11 {
		pass(5 * time.Minute)
		if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Unswept: 2}) {
			t.Fatalf("waiting: %+v, %v", report, err)
		}
	}
	if d.whileBanned != 1 {
		t.Fatalf("%d calls while banned, want one", d.whileBanned)
	}
	pass(10 * time.Minute)
	if _, err := s.Sweep(t.Context()); err != nil || len(in.received) == 0 {
		t.Fatalf("after the ban: %v, %d files recorded", err, len(in.received))
	}
	if n := strings.Count(logs.String(), "has banned the connectors' address"); n != 1 {
		t.Errorf("the ban is logged %d times, want once:\n%s", n, logs)
	}
}

// A ban longer than the first wait ends too: the waits double.
func TestSweepWaitsLongerEachTimeItIsStillBanned(t *testing.T) {
	d, _, s, pass, _ := defendedSetup(t, "erp", "retail")
	d.until = now.Add(4 * time.Hour)
	for range 24 * 12 {
		_, _ = s.Sweep(t.Context())
		pass(5 * time.Minute)
	}
	if d.whileBanned > 4 || d.now().Before(d.until) {
		t.Fatalf("%d calls while banned; still banned: %v", d.whileBanned, d.now().Before(d.until))
	}
	if report, err := s.Sweep(t.Context()); err != nil || report.Unswept != 0 {
		t.Fatalf("after the ban: %+v, %v", report, err)
	}
}

// A ban found between two files of a user stops the sweep there, not a call per file.
func TestSweepStopsAtABanBetweenTwoFiles(t *testing.T) {
	d, in, s, _, _ := defendedSetup(t, "erp", "retail")
	for i := range 5 {
		d.leave("retail", fmt.Sprintf("po-%d.edi", i), fmt.Sprintf("UNB+%d'", i))
	}
	in.after = func(received int) {
		if received == 2 {
			d.mu.Lock()
			d.until = d.now().Add(30 * time.Minute)
			d.mu.Unlock()
		}
	}
	if _, err := s.Sweep(t.Context()); refusalOf(err) != addressBanned {
		t.Fatalf("got %v, want the ban", err)
	}
	if d.whileBanned != 1 {
		t.Fatalf("%d calls while banned, want one", d.whileBanned)
	}
}

// A key SFTPGo does not take is the same for every user: one call, not one per user.
func TestSweepStopsWhenTheKeyIsRefused(t *testing.T) {
	d, _, s, pass, _ := defendedSetup(t, "erp", "retail")
	s.API.Key = []byte("another.key")
	for range 24 {
		_, _ = s.Sweep(t.Context())
		pass(5 * time.Minute)
	}
	if d.bans != 0 {
		t.Fatalf("banned %d times", d.bans)
	}
	if len(d.events) > 1 {
		t.Fatalf("%d refused calls within ten minutes, want one", len(d.events))
	}
	if _, err := s.Sweep(t.Context()); err == nil || refusalOf(err) != keyRefused {
		t.Fatalf("got %v, want the refused key", err)
	}
	s.API.Key = []byte("apikeyid.apikeysecret")
	pass(12 * time.Minute)
	if report, err := s.Sweep(t.Context()); err != nil || report.Unswept != 0 {
		t.Fatalf("with the right key: %+v, %v", report, err)
	}
}

// A refusal joined to the failures of other files is still seen, the gravest of them first.
func TestRefusalOfReadsJoinedErrors(t *testing.T) {
	failed := &StatusError{Op: "move", Status: 500}
	user := fmt.Errorf("download: %w", &StatusError{Status: 401, Refused: userRefused})
	banned := &StatusError{Status: 403, Refused: addressBanned}
	for _, c := range []struct {
		err  error
		want refusal
	}{
		{nil, notRefused}, {errors.New("timeout"), notRefused}, {failed, notRefused},
		{errors.Join(failed, user), userRefused},
		{fmt.Errorf("user %q: %w", "acme", errors.Join(failed, fmt.Errorf("recorded, then %w: %w", errNotMoved, banned), user)), addressBanned},
	} {
		if got := refusalOf(c.err); got != c.want {
			t.Errorf("%v: got %v, want %v", c.err, got, c.want)
		}
	}
}
