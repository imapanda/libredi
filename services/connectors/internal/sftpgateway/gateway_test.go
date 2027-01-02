package sftpgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/url"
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
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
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
		&Sweeper{PerMinute: unpaced, API: &API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}, Users: users, After: 10 * time.Second,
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
	g.now(t, "libredi-clean-processed", "clean-now")
	eventually(t, "the old file that was taken is deleted", func() bool { return len(names(t, old, ProcessedDir)) == 1 })
	if kept := names(t, old, ProcessedDir); kept[0] != "2-new.edi" {
		t.Errorf("kept %v", kept)
	}
	if n := len(names(t, old, WaitingDir)) + len(names(t, old, RejectedDir)) + len(names(t, old, InDir)); n != 3 {
		t.Errorf("%d files that were not taken are left, want 3", n)
	}
	if left := names(t, old, OutDir); len(left) != 2 {
		t.Fatalf("in the out folder, which that rule leaves alone: %v", left)
	}
	g.now(t, "libredi-clean-out", "clean-out-now")
	eventually(t, "the old file nobody took is deleted", func() bool { return slices.Equal(names(t, old, OutDir), []string{"2-new.edi"}) })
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

// A client whose connection drops between its upload and its rename (#928): its next upload under the
// temporary name is refused, until the sweeper set the first one aside.
func TestGatewayAnUploadNeverRenamedDoesNotBlockTheNext(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	hook, sweeper, logs := g.intakeOf(in, "gives-up")
	g.hookServer(t, hook)
	c := g.login(t, "gives-up")
	if err := put(c, "/in/orders.edi.filepart", "UNB+1'"); err != nil {
		t.Fatal(err)
	}
	if err := put(c, "/in/orders.edi.filepart", "UNB+1'"); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("the same name again: %v, want it refused: the test proves nothing otherwise", err)
	}
	for _, after := range []time.Duration{0, neverRenamed} {
		sweeper.Now = func() time.Time { return time.Now().Add(after) }
		if report, err := sweeper.Sweep(t.Context()); err != nil || report.Rejected != int(after/neverRenamed) {
			t.Fatalf("after %v: %+v, %v\n%s", after, report, err, logs)
		}
	}
	if err := errors.Join(put(c, "/in/orders.edi.filepart", "UNB+1'"), c.Rename("/in/orders.edi.filepart", "/in/orders.edi")); err != nil {
		t.Fatalf("its next try: %v", err)
	}
	eventually(t, "the order is recorded", func() bool { return len(in.of("gives-up")) == 1 })
	if got := names(t, c, RejectedDir); len(got) != 1 || !strings.HasSuffix(got[0], "-orders.edi.filepart") {
		t.Errorf("set aside: %v", got)
	}
}

// The connectors' account reaches the in and out folders of the users, for what it does there: in in/ it
// reads and moves, in out/ it writes and deletes too. Nothing else, and not over SSH.
func TestGatewayTheConnectorsAccountDoesNoMoreThanItNeeds(t *testing.T) {
	g := testGateway(t)
	api := &API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}
	if _, err := listed(t.Context(), api, "apart", InDir); err != nil {
		t.Fatalf("the in folder: %v", err)
	}
	for _, p := range []string{"/aside/secret.edi", "/in/../aside/secret.edi", "/out/../aside/secret.edi"} {
		if body, _, err := api.Open(t.Context(), "apart", p); err == nil {
			_ = body.Close()
			t.Errorf("read %s", p)
		}
	}
	if err := api.Move(t.Context(), "apart", "/aside/secret.edi", "/in/secret.edi"); err == nil {
		t.Error("moved a file out of another folder")
	}
	attempt := func(method, route, p string) error {
		resp, err := api.send(t.Context(), "attempt", "apart", method, route, url.Values{"path": {p}}, strings.NewReader("x"))
		if err == nil {
			_ = resp.Body.Close()
		}
		return err
	}
	for _, c := range []struct{ method, route, path string }{
		{http.MethodPost, "files/upload", "/in/planted.edi"},
		{http.MethodPost, "files/upload", "/planted.edi"},
		{http.MethodDelete, "files", "/in/.waiting/1797048895164265382-kept.edi"},
		{http.MethodDelete, "dirs", InDir},
		{http.MethodDelete, "dirs", OutDir},
		{http.MethodPost, "dirs", "/out/sub"},
	} {
		// Refused for its rights, not as a call SFTPGo does not know.
		if err := attempt(c.method, c.route, c.path); !errors.Is(err, fs.ErrPermission) {
			t.Errorf("%s %s %s: %v, want a refusal", c.method, c.route, c.path, err)
		}
	}
	if err := errors.Join(attempt(http.MethodPost, "files/upload", "/out/mine.edi"), attempt(http.MethodDelete, "files", "/out/mine.edi")); err != nil {
		t.Errorf("in the out folder, where it may: %v", err)
	}
	if _, err := g.dial("libredi-sweeper"); err == nil {
		t.Error("the account logs in over SSH")
	}
}

// outbox delivers into the out folder of a user.
func (g gateway) outbox(user string, files archive.Archive) *remote.Pusher {
	api := &API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}
	return &remote.Pusher{Dial: api.Outbox(user), Dir: OutDir, Archive: files,
		Retry: retry.Policy{MaxAttempts: 2, Initial: 100 * time.Millisecond, Max: time.Second}}
}

func archived(t *testing.T, files archive.Archive, content string) archive.Ref {
	t.Helper()
	ref, _, err := files.Put(t.Context(), strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	return ref
}

// A delivery into the out folder: the partner sees the file whole under its name or not at all, takes it
// and deletes it. Made again, it sends nothing while the file is there; another file under the name is
// never replaced.
func TestGatewayDeliversIntoTheOutFolder(t *testing.T) {
	g := testGateway(t)
	store := &archive.Memory{}
	pusher := g.outbox("collects", store)
	c := g.login(t, "collects")
	// What goes into out/ is no upload of the partner: the rules of the gateway do not post it.
	stopHook := g.hookServer(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		t.Errorf("the gateway posted a delivery to the hook: %s", r.URL)
	}))
	defer stopHook()

	large := strings.Repeat("UNB+UNOA:3+9520000000011'", 800_000) // 20 MB
	ref := archived(t, store, large)
	watch, stop := context.WithCancel(t.Context())
	partial := make(chan string, 1)
	go func() {
		defer close(partial)
		for watch.Err() == nil {
			entries, err := c.ReadDir(OutDir)
			for _, e := range entries {
				if !strings.HasSuffix(e.Name(), ".part") && e.Size() != int64(len(large)) {
					partial <- fmt.Sprintf("%s, %d bytes", e.Name(), e.Size())
					return
				}
			}
			if err != nil {
				partial <- err.Error()
				return
			}
		}
	}()
	for i := range 2 {
		d, err := pusher.Push(t.Context(), "despatch.edi", ref)
		if err != nil || d.AlreadyPresent != (i == 1) {
			t.Fatalf("delivery %d: %+v, %v", i, d, err)
		}
	}
	stop()
	if seen := <-partial; seen != "" {
		t.Errorf("the partner saw %s", seen)
	}
	if _, err := pusher.Push(t.Context(), "despatch.edi", archived(t, store, "UNB+OTHER'")); !errors.Is(err, remote.ErrConflict) {
		t.Errorf("another file under the name: %v, want a conflict", err)
	}
	longest := strings.Repeat("n", 196) + ".edi" // what the contract of the deliveries allows
	for name, content := range map[string]string{"empty.edi": "", "été 100%+1 #2.edi": "UNB+NAMES'", longest: "UNB+LONG'"} {
		if _, err := pusher.Push(t.Context(), name, archived(t, store, content)); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if d, err := pusher.Push(t.Context(), name, archived(t, store, content)); err != nil || !d.AlreadyPresent {
			t.Errorf("%s again: %+v, %v", name, d, err)
		}
	}

	f, err := c.Open("/out/despatch.edi")
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(f)
	_ = f.Close()
	if err != nil || string(got) != large {
		t.Errorf("the partner took %d bytes, %v; want %d", len(got), err, len(large))
	}
	if list := names(t, c, OutDir); len(list) != 4 {
		t.Errorf("in the folder: %v", list)
	}
	// SFTPGo itself refuses what the Pusher looks at first: two deliveries at the same moment.
	if err := (&API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}).Move(t.Context(), "collects", "/out/empty.edi", "/out/despatch.edi"); !errors.Is(err, fs.ErrPermission) {
		t.Errorf("a file moved onto another: %v, want it refused", err)
	}
	untaken, err := (&API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}).Untaken(t.Context(), []string{"no-such-user", "collects"})
	if err != nil || len(untaken) != 2 || untaken[0].Files != 0 || untaken[1].Files != 4 || time.Since(untaken[1].Oldest).Abs() > time.Minute {
		t.Errorf("what nobody took yet: %+v, %v; want 4 files of a moment ago", untaken, err)
	}
	if err := put(c, "/out/mine.edi", "UNB"); err == nil {
		t.Error("the partner wrote into its out folder")
	}
	for _, name := range names(t, c, OutDir) {
		if err := c.Remove(path.Join(OutDir, name)); err != nil {
			t.Errorf("the partner deletes %s: %v", name, err)
		}
	}
	_, err = g.outbox("no-such-user", store).Push(t.Context(), "a.edi", ref)
	if coded := obs.Coder(nil); !errors.As(err, &coded) || coded.Code() != "SFTPGO_OUT_FOLDER" || retry.IsPermanent(err) {
		t.Errorf("a user the gateway does not have: %v, want no out folder, to try again", err)
	}
}

// What the connectors write into out/ is not added to what its user holds, and what the user deletes
// there is taken off: each night, the rules count again, or its quota would have no end.
func TestGatewayCountsAgainWhatAUserHolds(t *testing.T) {
	g := testGateway(t)
	g.like(t, "renames", map[string]any{"quota_size": 1_000_000}, "counted")
	store := &archive.Memory{}
	c := g.login(t, "counted")
	if err := put(c, "/in/one.tmp", strings.Repeat("x", 1000)); err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		name := fmt.Sprintf("%d.edi", i)
		if _, err := g.outbox("counted", store).Push(t.Context(), name, archived(t, store, strings.Repeat("y", 50_000+i))); err != nil {
			t.Fatal(err)
		}
		if err := c.Remove(path.Join(OutDir, name)); err != nil {
			t.Fatal(err)
		}
	}
	used := func() int64 {
		var user struct {
			Used int64 `json:"used_quota_size"`
		}
		g.admins(t, "/users/counted", &user)
		return user.Used
	}
	if got := used(); got >= 1000 {
		t.Fatalf("SFTPGo counts %d: it adds what the connectors write, and the rule is of no use", got)
	}
	g.now(t, "libredi-clean-processed", "count-now")
	eventually(t, "the count is right", func() bool { return used() == 1000 })
}

// now runs a nightly rule of scripts/sftp-gateway.sh: SFTPGo starts by hand only a rule made for it, so
// it is a copy of it, under another name.
func (g gateway) now(t *testing.T, rule, name string) {
	t.Helper()
	var nightly map[string]any
	g.admins(t, "/eventrules/"+rule, &nightly)
	delete(nightly, "id")
	delete(nightly["conditions"].(map[string]any), "schedules")
	nightly["name"], nightly["trigger"] = name, 6
	g.administer(t, http.MethodPost, "/eventrules", nightly, &map[string]any{})
	g.administer(t, http.MethodPost, "/eventrules/run/"+name, nil, &map[string]any{})
}
