package sftpgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

/*
 * The gateway itself: SFTPGo, the image of compose.yaml, with the rules, the sweeper's account and the
 * users that scripts/sftp-gateway.sh makes, in front of this package's Hook and Sweeper.
 * scripts/test-sftp-intake.sh starts it and runs these tests, which are skipped without it:
 *
 *   LIBREDI_TEST_GATEWAY_SFTP   host:port of its SFTP server
 *   LIBREDI_TEST_GATEWAY_API    its REST API, without /api/v2
 *   LIBREDI_TEST_GATEWAY_HOOK   the port its rules post to, on this machine
 *   LIBREDI_TEST_GATEWAY_KEY    the file of the sweeper's API key
 *   LIBREDI_TEST_GATEWAY_ADMIN  the file of an administrator's token
 *   LIBREDI_TEST_GATEWAY_SSH    the file of the private key of every user
 *
 * The users: one a test, each named after its test.
 */

type gateway struct {
	addr, api, hookPort string
	sweeperKey, admin   []byte
	signer              ssh.Signer
}

func testGateway(t *testing.T) gateway {
	t.Helper()
	g := gateway{addr: os.Getenv("LIBREDI_TEST_GATEWAY_SFTP"), api: os.Getenv("LIBREDI_TEST_GATEWAY_API"),
		hookPort: os.Getenv("LIBREDI_TEST_GATEWAY_HOOK")}
	if g.addr == "" {
		t.Skip("LIBREDI_TEST_GATEWAY_SFTP is not set: scripts/test-sftp-intake.sh runs this test")
	}
	read := func(name string) []byte {
		content, err := os.ReadFile(os.Getenv(name))
		if err != nil {
			t.Fatal(name, err)
		}
		return bytes.TrimSpace(content)
	}
	g.sweeperKey, g.admin = read("LIBREDI_TEST_GATEWAY_KEY"), read("LIBREDI_TEST_GATEWAY_ADMIN")
	var err error
	if g.signer, err = ssh.ParsePrivateKey(read("LIBREDI_TEST_GATEWAY_SSH")); err != nil {
		t.Fatal(err)
	}
	return g
}

// login opens an SFTP session as a partner does.
func (g gateway) login(t *testing.T, user string) *sftp.Client {
	t.Helper()
	client, err := g.dial(user)
	if err != nil {
		t.Fatalf("%s logs in: %v", user, err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func (g gateway) config(user string) *ssh.ClientConfig {
	return &ssh.ClientConfig{User: user, Auth: []ssh.AuthMethod{ssh.PublicKeys(g.signer)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 20 * time.Second} // #nosec G106 -- a server of this test, on this machine
}

func (g gateway) dial(user string) (*sftp.Client, error) {
	conn, err := ssh.Dial("tcp", g.addr, g.config(user))
	if err != nil {
		return nil, err
	}
	client, err := sftp.NewClient(conn)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	go func() { // closing the client closes its channel only
		_ = client.Wait()
		_ = conn.Close()
	}()
	return client, nil
}

func put(c *sftp.Client, name, content string) error {
	f, err := c.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return err
	}
	_, err = io.WriteString(f, content)
	return errors.Join(err, f.Close())
}

// hookServer serves h where the rules post to, until stop.
func (g gateway) hookServer(t *testing.T, h http.Handler) (stop func()) {
	t.Helper()
	var l net.Listener
	eventually(t, "the port of the hook is free", func() bool {
		var err error
		l, err = net.Listen("tcp", ":"+g.hookPort) // #nosec G102 -- SFTPGo reaches it from its container
		return err == nil
	})
	srv := &http.Server{Handler: h, ReadHeaderTimeout: time.Minute}
	go func() { _ = srv.Serve(l) }()
	var once sync.Once
	stop = func() { once.Do(func() { _ = srv.Close() }) }
	t.Cleanup(stop)
	return stop
}

// ledger is an api that keeps one message for each idempotency key, in the order they came.
type ledger struct {
	mu   sync.Mutex
	keys map[string]bool
	got  []Upload
	// lost makes Receive record the upload and fail: the answer that does not come back.
	lost bool
}

func (l *ledger) Receive(_ context.Context, u Upload) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.keys[u.IdempotencyKey] {
		if l.keys == nil {
			l.keys = map[string]bool{}
		}
		l.keys[u.IdempotencyKey] = true
		l.got = append(l.got, u)
	}
	if l.lost {
		return "", errors.New("the answer is lost")
	}
	return "m-" + u.IdempotencyKey, nil
}

func (l *ledger) Recorded(context.Context, Upload, time.Time, func(string) bool) (string, error) {
	return "", nil
}

// of are the uploads of a user, in the order they were recorded.
func (l *ledger) of(user string) []Upload {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(l.got), func(u Upload) bool { return u.User != user })
}

// intakeOf is the connectors' side of the gateway: the hook and the sweeper on one archive.
func (g gateway) intakeOf(in SweepIntake, users ...string) (*Hook, *Sweeper, *bytes.Buffer) {
	store := &archive.Memory{}
	logs := &bytes.Buffer{}
	return &Hook{Username: "sftpgo", Password: []byte("fictitious-hook-password"), Archive: store, Intake: in},
		&Sweeper{API: &API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}, Users: users, After: 10 * time.Second,
			Intake: in, Archive: store, Log: slog.New(slog.NewJSONHandler(logs, nil))}, logs
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	within(t, time.Minute, what, ok)
}

func within(t *testing.T, patience time.Duration, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(patience); !ok(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("not within %v: %s", patience, what)
		}
	}
}

// names lists the files of a folder as its partner sees it.
func names(t *testing.T, c *sftp.Client, dir string) []string {
	t.Helper()
	entries, err := c.ReadDir(dir)
	if err != nil {
		t.Fatalf("%s: %v", dir, err)
	}
	list := []string{}
	for _, e := range entries {
		if !e.IsDir() {
			list = append(list, e.Name())
		}
	}
	return list
}

func original(list []string) []string {
	out := []string{}
	for _, n := range list {
		_, name, _ := strings.Cut(n, "-")
		out = append(out, name)
	}
	slices.Sort(out)
	return out
}

// An upload becomes one message, and so does the same file uploaded again; a file under a client's
// temporary name becomes one once it is renamed, and the hook hears nothing of it before.
func TestGatewayRecordsUploadsAndRenames(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	hook, _, _ := g.intakeOf(in)
	var calls []string
	var mu sync.Mutex
	g.hookServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, r.URL.Path)
		mu.Unlock()
		hook.ServeHTTP(w, r)
	}))
	c := g.login(t, "renames")
	for n := 1; n <= 2; n++ {
		if err := put(c, "/in/orders.edi", "UNB+1'"); err != nil {
			t.Fatal(err)
		}
		eventually(t, "the upload is recorded and moved", func() bool {
			return len(in.of("renames")) == n && len(names(t, c, ProcessedDir)) == n && len(names(t, c, InDir)) == 0
		})
	}
	for _, name := range []string{"a.edi.filepart", "b.TMP", ".c.edi", "d.Part"} {
		if err := put(c, "/in/"+name, "UNB+"+name); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(time.Second)
	mu.Lock()
	if len(calls) != 2 {
		t.Errorf("the hook was called %d times, want 2: the temporary names are not for it", len(calls))
	}
	mu.Unlock()
	if left := names(t, c, InDir); len(left) != 4 {
		t.Fatalf("in /in: %v, want the four temporary names", left)
	}
	if err := c.Rename("/in/a.edi.filepart", "/in/a.edi"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the renamed file is recorded and moved", func() bool {
		return len(names(t, c, ProcessedDir)) == 3 && len(names(t, c, InDir)) == 3
	})
	got := in.of("renames")
	if last := got[len(got)-1]; len(got) != 3 || last.Path != "/in/a.edi" || got[0].IdempotencyKey == got[1].IdempotencyKey {
		t.Fatalf("recorded %+v", got)
	}
}

// #661: while the connectors are down, a partner that always uses one name uploads three orders. Each
// is accepted, none replaces another, and the sweeper records the three in their order, once. So does
// a file renamed from a temporary name.
func TestGatewayKeepsEveryUploadWhileTheConnectorsAreDown(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	_, sweeper, logs := g.intakeOf(in, "fixed-name")
	c := g.login(t, "fixed-name")
	for i := 1; i <= 3; i++ {
		if err := put(c, "/in/orders.edi", fmt.Sprintf("UNB+%d'", i)); err != nil {
			t.Fatalf("order %d: %v", i, err)
		}
		eventually(t, "the order waits under a name of its own", func() bool { return len(names(t, c, WaitingDir)) == i })
	}
	if err := errors.Join(put(c, "/in/late.edi.filepart", "UNB+4'"), c.Rename("/in/late.edi.filepart", "/in/late.edi")); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the renamed order waits", func() bool { return len(names(t, c, WaitingDir)) == 4 })
	report, err := sweeper.Sweep(t.Context())
	if err != nil || report != (SweepReport{Recorded: 4}) {
		t.Fatalf("report %+v, %v\n%s", report, err, logs)
	}
	var sent []string
	for _, u := range in.of("fixed-name") {
		sent = append(sent, u.Path+" "+string(u.Ref))
	}
	want := []string{"/in/orders.edi " + sha256Hex("UNB+1'"), "/in/orders.edi " + sha256Hex("UNB+2'"),
		"/in/orders.edi " + sha256Hex("UNB+3'"), "/in/late.edi " + sha256Hex("UNB+4'")}
	if !slices.Equal(sent, want) {
		t.Errorf("recorded %v, want %v", sent, want)
	}
	if left := names(t, c, WaitingDir); len(left) != 0 || len(names(t, c, ProcessedDir)) != 4 {
		t.Errorf("left waiting: %v; processed: %v", left, names(t, c, ProcessedDir))
	}
}

// An upload the hook recorded, its answer lost: the sweeper sends it with the key of the hook, and the
// api has one message.
func TestGatewayAnUploadWhoseAnswerIsLostIsOneMessage(t *testing.T) {
	g := testGateway(t)
	in := &ledger{lost: true}
	hook, sweeper, logs := g.intakeOf(in, "lost-answer")
	g.hookServer(t, hook)
	c := g.login(t, "lost-answer")
	if err := errors.Join(put(c, "/in/a.edi", "UNB+A'"), put(c, "/in/b.tmp", "UNB+B'"), c.Rename("/in/b.tmp", "/in/b.edi")); err != nil {
		t.Fatal(err)
	}
	eventually(t, "both wait", func() bool { return len(names(t, c, WaitingDir)) == 2 })
	in.mu.Lock()
	in.lost = false
	in.mu.Unlock()
	if report, err := sweeper.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 2}) {
		t.Fatalf("report %+v, %v\n%s", report, err, logs)
	}
	if got := in.of("lost-answer"); len(got) != 2 {
		t.Fatalf("%d messages of two uploads: %+v", len(got), got)
	}
}

// #660: the limits of a partner's user (its one session, taken; the address it may come from, which is
// not the connectors'; every password denied) do not stop the sweeper, and five users the gateway does
// not have do not get it banned.
func TestGatewaySweepsAUserWhoseLimitsRefuseTheConnectors(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	_, sweeper, logs := g.intakeOf(in, "absent-1", "absent-2", "absent-3", "absent-4", "absent-5", "one-session", "elsewhere")
	c := g.login(t, "one-session") // its only session, held during the sweeps
	if err := put(c, "/in/orders.edi", "UNB+1'"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the order waits", func() bool { return len(names(t, c, WaitingDir)) == 1 })
	if _, err := g.dial("one-session"); err == nil {
		t.Fatal("a second session was accepted: the limit is not set, and the test proves nothing")
	}
	if _, err := g.dial("elsewhere"); err == nil {
		t.Fatal("elsewhere logs in from this address: the limit is not set, and the test proves nothing")
	}
	for range 6 {
		if report, err := sweeper.Sweep(t.Context()); err != nil || report.Unswept != 5 {
			t.Fatalf("report %+v, %v\n%s", report, err, logs)
		}
	}
	for _, user := range []string{"one-session", "elsewhere"} {
		if got := in.of(user); len(got) != 1 || got[0].Path != "/in/orders.edi" {
			t.Fatalf("recorded of %s: %+v", user, got)
		}
	}
	// What the defender has against the addresses it knows: nothing of the sweeper.
	var hosts []struct {
		IP    string `json:"ip"`
		Score int    `json:"score"`
		Ban   string `json:"ban_time"`
	}
	g.admins(t, "/defender/hosts", &hosts)
	for _, h := range hosts {
		if h.Ban != "" {
			t.Errorf("the gateway banned %+v", h)
		}
	}
}

// #854: while the sweeper has no account and acts as the user, a user that the script set up lets it
// take the files that wait, in in/.waiting and in in/, and move them.
func TestGatewaySweepsAsTheUserWithoutAnAccount(t *testing.T) {
	g := testGateway(t)
	var made struct {
		Key string `json:"key"`
	}
	g.administer(t, http.MethodPost, "/apikeys", map[string]any{"name": "sweeper-of-rc.1", "scope": 2}, &made)
	in := &ledger{}
	_, sweeper, logs := g.intakeOf(in, "acted-as")
	sweeper.API = &API{URL: g.api, Key: []byte(made.Key)}
	c := g.login(t, "acted-as")
	if err := put(c, "/in/orders.edi", "UNB+1'"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the order waits", func() bool { return len(names(t, c, WaitingDir)) == 1 })
	eventually(t, "the sweeper takes it", func() bool {
		report, err := sweeper.Sweep(t.Context())
		if err != nil || report.Failed+report.Unswept != 0 {
			t.Fatalf("report %+v, %v\n%s", report, err, logs)
		}
		return len(in.of("acted-as")) == 1
	})
	if waiting, processed := names(t, c, WaitingDir), names(t, c, ProcessedDir); len(waiting) != 0 || len(processed) != 1 {
		t.Errorf("waiting %v, processed %v", waiting, processed)
	}
}

// admins reads a route of SFTPGo's administration.
func (g gateway) admins(t *testing.T, route string, into any) {
	t.Helper()
	g.administer(t, http.MethodGet, route, nil, into)
}

// like makes users with the settings of another, which scripts/sftp-gateway.sh made, and with more.
func (g gateway) like(t *testing.T, model string, more map[string]any, users ...string) {
	t.Helper()
	var user map[string]any
	g.admins(t, "/users/"+model, &user)
	maps.Copy(user, more)
	for _, name := range users {
		delete(user, "id")
		user["username"], user["home_dir"] = name, "/srv/sftpgo/"+name
		g.administer(t, http.MethodPost, "/users", user, &map[string]any{})
	}
}

func (g gateway) administer(t *testing.T, method, route string, body, into any) {
	t.Helper()
	var sent bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&sent).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req, err := http.NewRequestWithContext(t.Context(), method, g.api+"/api/v2"+route, &sent)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", string(g.admin))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode/100 != 2 {
		t.Fatalf("%s %s: HTTP %d", method, route, resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(into); err != nil {
		t.Fatal(err)
	}
}

// What a partner may not do: replace its file that waits, touch the folders of the rules, make one.
// Its file is the one recorded, and its second upload of the name is refused while the first is there.
func TestGatewayAPartnerReplacesNothing(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	hook, _, _ := g.intakeOf(in)
	hold, held := make(chan struct{}), make(chan struct{}, 8)
	g.hookServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		held <- struct{}{}
		<-hold
		hook.ServeHTTP(w, r)
	}))
	release := sync.OnceFunc(func() { close(hold) })
	t.Cleanup(release)
	c := g.login(t, "no-overwrite")
	if err := put(c, "/in/orders.edi", "UNB+FIRST'"); err != nil {
		t.Fatal(err)
	}
	<-held
	if err := put(c, "/in/orders.edi", "UNB+SECOND'"); !errors.Is(err, os.ErrPermission) {
		t.Errorf("a second upload of the name while the first is taken: %v, want a refusal", err)
	}
	if err := errors.Join(put(c, "/in/second.tmp", "UNB+SECOND'")); err != nil {
		t.Fatal(err)
	}
	for what, err := range map[string]error{
		"a rename over the file":     c.PosixRename("/in/second.tmp", "/in/orders.edi"),
		"a folder in /in":            c.Mkdir("/in/2027"),
		"a file put in .waiting":     put(c, WaitingDir+"/1-a.edi", "UNB"),
		"a file renamed to .waiting": c.Rename("/in/second.tmp", WaitingDir+"/1-b.edi"),
		"the removal of the file":    c.Remove("/in/orders.edi"),
		"the download of the file":   func() error { _, err := c.Open("/in/orders.edi"); return err }(),
		"a file in the home folder":  put(c, "/orders.edi", "UNB"),
	} {
		if err == nil {
			t.Errorf("%s: allowed", what)
		}
	}
	release()
	eventually(t, "the first order is recorded", func() bool { return len(names(t, c, ProcessedDir)) == 1 })
	if got := in.of("no-overwrite"); len(got) != 1 || string(got[0].Ref) != sha256Hex("UNB+FIRST'") {
		t.Fatalf("recorded %+v", got)
	}
}

// The home folder of the sweeper's account holds every partner's, so a link in one partner's folder can
// lead it to another's: it takes files only, and looks into the folders of the rules only. The links
// are made on the gateway's storage: a partner's user may make none.
func TestGatewayTheSweeperFollowsNoLink(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	_, sweeper, logs := g.intakeOf(in, "links", "linked-waiting")
	if report, err := sweeper.Sweep(t.Context()); err != nil || report != (SweepReport{}) {
		t.Fatalf("report %+v, %v\n%s", report, err, logs)
	}
	if len(in.got) != 0 {
		t.Fatalf("recorded another partner's file: %+v", in.got)
	}
}

// #672: what a partner may leave on the gateway's disk. A file over what the connectors take is
// refused while it comes, one over the partner's quota too, and the files taken long ago go, those of
// this month and everything that is not taken yet staying.
func TestGatewayTheDiskOfAPartner(t *testing.T) {
	g := testGateway(t)
	g.like(t, "renames", map[string]any{"quota_size": 200_000}, "small-disk")
	c := g.login(t, "small-disk")
	if err := put(c, "/in/one.tmp", strings.Repeat("x", 150_000)); err != nil {
		t.Fatal(err)
	}
	if err := put(c, "/in/two.tmp", strings.Repeat("x", 150_000)); err == nil {
		t.Error("a file over the quota was accepted")
	}
	r := g.login(t, "renames")
	f, err := r.Create("/in/huge.tmp")
	if err != nil {
		t.Fatal(err)
	}
	_, err = io.Copy(f, io.LimitReader(zeros{}, 51<<20))
	if err = errors.Join(err, f.Close()); err == nil {
		t.Error("a file of 51 MiB was accepted")
	}
	if left := append(names(t, c, InDir), names(t, r, InDir)...); slices.Contains(left, "two.tmp") || slices.Contains(left, "huge.tmp") {
		t.Errorf("left of the refused files: %v", left)
	}

	old := g.login(t, "old-files")
	before := len(names(t, old, ProcessedDir)) + len(names(t, old, WaitingDir)) + len(names(t, old, RejectedDir)) + len(names(t, old, InDir))
	if before != 5 {
		t.Fatalf("%d files of scripts/test-sftp-intake.sh, want 5", before)
	}
	// The rule runs at night, and SFTPGo starts by hand only a rule made for it: the same, to run now.
	var nightly map[string]any
	g.admins(t, "/eventrules/libredi-clean-processed", &nightly)
	delete(nightly, "id")
	conditions := nightly["conditions"].(map[string]any)
	delete(conditions, "schedules")
	nightly["name"], nightly["trigger"] = "clean-now", 6
	g.administer(t, http.MethodPost, "/eventrules", nightly, &map[string]any{})
	g.administer(t, http.MethodPost, "/eventrules/run/clean-now", nil, &map[string]any{})
	eventually(t, "the old file that was taken is deleted", func() bool { return len(names(t, old, ProcessedDir)) == 1 })
	if kept := names(t, old, ProcessedDir); kept[0] != "2-new.edi" {
		t.Errorf("kept %v", kept)
	}
	if n := len(names(t, old, WaitingDir)) + len(names(t, old, RejectedDir)) + len(names(t, old, InDir)); n != 3 {
		t.Errorf("%d files that were not taken are left, want 3", n)
	}
}

// zeros is an endless file.
type zeros struct{}

func (zeros) Read(p []byte) (int, error) { return len(p), nil }

// A file whose client keeps its time, years ago, is deleted after the days it was there, not at once:
// the rule gives it the time it was taken.
func TestGatewayAFileTakenHasTheTimeItWasTaken(t *testing.T) {
	g := testGateway(t)
	hook, _, _ := g.intakeOf(&ledger{})
	entered, release := make(chan struct{}), make(chan struct{})
	g.hookServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		hook.ServeHTTP(w, r)
	}))
	g.like(t, "renames", map[string]any{"permissions": map[string]any{"/": []string{"list"},
		"/in": []string{"list", "upload", "rename_files", "chtimes"}, "/in/*": []string{"list"}}}, "keeps-times")
	c := g.login(t, "keeps-times")
	if err := put(c, "/in/orders.edi", "UNB+1'"); err != nil {
		t.Fatal(err)
	}
	<-entered
	long := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := c.Chtimes("/in/orders.edi", long, long); err != nil {
		t.Fatal(err)
	}
	close(release)
	eventually(t, "the file is taken", func() bool { return len(names(t, c, ProcessedDir)) == 1 })
	entries, err := c.ReadDir(ProcessedDir)
	if err != nil || time.Since(entries[0].ModTime()) > time.Hour {
		t.Errorf("the file taken is of %v, %v", entries[0].ModTime(), err)
	}
}

// The sweeper's account reaches the in folders, and nothing else of a partner: not its out folder, by
// any spelling; it puts and removes nothing, and does not log in over SSH.
func TestGatewayTheSweepersAccountReachesTheInFoldersOnly(t *testing.T) {
	g := testGateway(t)
	api := &API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}
	if _, err := listed(t.Context(), api, "renames", InDir); err != nil {
		t.Fatalf("the in folder: %v", err)
	}
	for _, p := range []string{"/out/secret.edi", "/in/../out/secret.edi", "/in/.processed/../../out/secret.edi"} {
		if body, _, err := api.Open(t.Context(), "renames", p); err == nil {
			_ = body.Close()
			t.Errorf("read %s", p)
		}
	}
	if err := api.Move(t.Context(), "renames", "/out/secret.edi", "/in/secret.edi"); err == nil {
		t.Error("moved a file out of /out")
	}
	for _, call := range []struct{ method, route string }{
		{http.MethodPost, "files/upload?path=/renames/in/planted.edi"},
		{http.MethodDelete, "files?path=/renames/in"},
		{http.MethodDelete, "dirs?path=/renames/in"},
	} {
		resp, err := api.call(t.Context(), "attempt", "renames", call.method, call.route, nil)
		if err == nil {
			_ = resp.Body.Close()
			t.Errorf("%s %s: allowed", call.method, call.route)
		}
	}
	if _, err := g.dial("libredi-sweeper"); err == nil {
		t.Error("the account logs in over SSH")
	}
	if got, err := listed(t.Context(), api, "renames", InDir); err != nil || !slices.ContainsFunc(got, func(e Entry) bool { return path.Join(InDir, e.Name) == ProcessedDir }) {
		t.Errorf("the folder after the attempts: %v, %v", got, err)
	}
}
