package sftpgateway

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// fakeSFTPGo serves the user APIs the sweeper calls, over files kept in memory per user.
type fakeSFTPGo struct {
	mu      sync.Mutex
	key     string
	files   map[string]map[string]fakeFile // user -> path -> file
	calls   []string
	headers []string
	// moveStatus, when set, is the answer to every move: 500 for a failure, 404 for a file
	// the rule moved first.
	moveStatus int
	failMove   map[string]bool   // paths whose move fails (500)
	failGet    map[string]bool   // paths whose download fails (500)
	whileRead  func(path string) // called, under the lock, once a file was downloaded
}

type fakeFile struct {
	body     string
	modified time.Time
	dir      bool
	listed   int // the size the listing gives, when not that of body (a file still written)
}

func (f *fakeSFTPGo) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := r.Header.Get("X-SFTPGO-API-KEY")
	user, ok := strings.CutPrefix(key, f.key+".")
	if !ok || f.files[user] == nil { // as v2.8.0 answers
		w.WriteHeader(http.StatusUnauthorized)
		text := "the user associated with the provided api key cannot be authenticated"
		if !ok {
			text = "the provided api key cannot be authenticated"
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"error": text, "message": ""})
		return
	}
	files := f.files[user]
	p := r.URL.Query().Get("path")
	f.calls = append(f.calls, r.Method+" "+r.URL.Path+" "+user+" "+p)
	f.headers = append(f.headers, key)
	switch r.Method + " " + r.URL.Path {
	case "POST /api/v2/user/files/upload": // as v2.8.0: whole or not at all, and no overwrite
		body, err := io.ReadAll(r.Body)
		switch _, exists := files[p]; {
		case err != nil:
			w.WriteHeader(http.StatusInternalServerError)
		case !files[path.Dir(p)].dir:
			w.WriteHeader(http.StatusNotFound)
		case exists:
			w.WriteHeader(http.StatusForbidden)
		default:
			files[p] = fakeFile{body: string(body), modified: now}
			w.WriteHeader(http.StatusCreated)
		}
	case "DELETE /api/v2/user/files":
		if _, ok := files[p]; !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		delete(files, p)
	case "GET /api/v2/user/dirs":
		if d, ok := files[p]; !ok || !d.dir {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		entries := []map[string]any{}
		for name, file := range files {
			if path.Dir(name) != p || name == p {
				continue
			}
			mode := uint32(0o644)
			if file.dir {
				mode = 0x80000000 | 0o755
			}
			size := len(file.body)
			if file.listed != 0 {
				size = file.listed
			}
			entries = append(entries, map[string]any{"name": path.Base(name), "size": size,
				"mode": mode, "last_modified": file.modified.Format(time.RFC3339)})
		}
		_ = json.NewEncoder(w).Encode(entries)
	case "GET /api/v2/user/files":
		file, ok := files[p]
		if !ok || file.dir {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if f.failGet[p] {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if r.Header.Get("Range") == "" {
			if f.whileRead != nil {
				defer func() { f.whileRead(p) }()
			}
		} else if file.body == "" {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable) // as SFTPGo v2.8.0 does
			return
		}
		w.Header().Set("Last-Modified", file.modified.UTC().Format(http.TimeFormat))
		if r.Header.Get("Range") == "bytes=0-0" {
			if file.body == "" {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(file.body)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = io.WriteString(w, file.body[:1])
			return
		}
		_, _ = io.WriteString(w, file.body)
	case "POST /api/v2/user/dirs":
		if _, ok := files[p]; ok {
			w.WriteHeader(http.StatusInternalServerError) // as v2.8.0 answers for a folder that exists
			return
		}
		files[p] = fakeFile{dir: true}
		w.WriteHeader(http.StatusCreated)
	case "POST /api/v2/user/file-actions/move":
		if f.moveStatus == http.StatusNotFound {
			delete(files, p) // the rule moved it first
		}
		if f.moveStatus != 0 || f.failMove[p] {
			w.WriteHeader(cmp(f.moveStatus, http.StatusInternalServerError))
			return
		}
		target := r.URL.Query().Get("target")
		file, ok := files[p]
		if _, dirOK := files[path.Dir(target)]; !ok || !dirOK {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if _, exists := files[target]; exists {
			w.WriteHeader(http.StatusForbidden) // no overwrite
			return
		}
		delete(files, p)
		files[target] = file
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// in lists the names of the files of a folder of user.
func (f *fakeSFTPGo) in(user, dir string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var names []string
	for name, file := range f.files[user] {
		if path.Dir(name) == dir && !file.dir {
			names = append(names, path.Base(name))
		}
	}
	return names
}

// recordingIntake records what it receives; refuse names files it refuses for good, and
// down makes every call fail.
type recordingIntake struct {
	mu       sync.Mutex
	received []Upload
	refuse   map[string]bool
	down     bool
	wait     time.Duration // asks to wait this long (429) when set
	// before are the messages the api has already, for Recorded; lost makes Recorded fail.
	before []recordedBefore
	lost   error
	asked  []time.Time        // since when it was asked
	after  func(received int) // told of each file received
}

// recordedBefore is a message the api has: the file it was made of, and when it was received.
type recordedBefore struct {
	id, user, path, content string
	at                      time.Time
}

func (r *recordingIntake) Recorded(_ context.Context, u Upload, since time.Time, not func(string) bool) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.asked = append(r.asked, since)
	if r.lost != nil {
		return "", r.lost
	}
	if r.down {
		return "", errors.New("api unavailable")
	}
	for _, m := range r.before {
		if m.user == u.User && m.path == u.Path && sha256Hex(m.content) == string(u.Ref) && !m.at.Before(since) && !not(m.id) {
			return m.id, nil
		}
	}
	return "", nil
}

func (r *recordingIntake) Receive(_ context.Context, u Upload) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.down {
		return "", errors.New("api unavailable")
	}
	if r.wait > 0 {
		return "", retry.After(errors.New("intake answered 429"), r.wait)
	}
	if r.refuse[u.FileName] {
		return "", ErrRejected
	}
	r.received = append(r.received, u)
	if r.after != nil {
		r.after(len(r.received))
	}
	return "msg-" + u.FileName, nil
}

var now = time.Date(2026, 12, 11, 23, 0, 0, 0, time.UTC)

func sweepSetup(t *testing.T) (*fakeSFTPGo, *recordingIntake, *Sweeper, *bytes.Buffer) {
	t.Helper()
	old := now.Add(-time.Hour)
	fake := &fakeSFTPGo{key: "apikeyid.apikeysecret", files: map[string]map[string]fakeFile{
		"retail": {
			"/in":             {dir: true},
			"/in/po-0100.edi": {body: "UNB+UNOA:3+RETAIL'", modified: old},
			"/in/po-0101.edi": {body: "UNB+UNOA:3+FRESH'", modified: now.Add(-time.Minute)},
			"/in/.sftpgo-upload.cv7abcdefghijklmnopq.po-0102.edi": {body: "partial", modified: old},
			"/in/.processed":       {dir: true},
			"/in/sub":              {dir: true},
			"/in/refused.edi":      {body: "not edifact", modified: old},
			"/in/.processed/a.edi": {body: "done before", modified: old},
		},
		"erp": {}, // no in folder yet
	}}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	in := &recordingIntake{refuse: map[string]bool{"refused.edi": true}}
	var logs bytes.Buffer
	s := &Sweeper{
		PerMinute: unpaced,
		API:       &API{URL: srv.URL, Key: []byte("apikeyid.apikeysecret")},
		Users:     []string{"retail", "erp"},
		After:     10 * time.Minute,
		Intake:    in,
		Archive:   &archive.Memory{},
		Log:       slog.New(slog.NewJSONHandler(&logs, nil)),
		Now:       func() time.Time { return now },
	}
	return fake, in, s, &logs
}

// #421: a file the hook did not get recorded is sent again with the hook's idempotency
// key, then moved as the rule moves it; a fresh upload, hidden files and folders are left.
func TestSweepSendsAgainWhatTheHookLeftInTheInFolder(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	report, err := s.Sweep(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if report != (SweepReport{Recorded: 1, Rejected: 1}) {
		t.Fatalf("report %+v", report)
	}
	if len(in.received) != 1 {
		t.Fatalf("intake got %+v, want po-0100.edi alone", in.received)
	}
	got := in.received[0]
	if got.User != "retail" || got.Path != "/in/po-0100.edi" || got.FileName != "po-0100.edi" ||
		got.IdempotencyKey != uploadKey("retail", "/in/po-0100.edi", sha256Hex("UNB+UNOA:3+RETAIL'"), leftSince(now.Add(-time.Hour))) ||
		got.Size != int64(len("UNB+UNOA:3+RETAIL'")) || !got.Ref.Valid() {
		t.Fatalf("intake got %+v", got)
	}
	if b, err := s.Archive.Get(t.Context(), got.Ref); err != nil {
		t.Fatal(err)
	} else {
		_ = b.Close()
	}
	left := strings.Join(fake.in("retail", "/in"), ",")
	if upload := ".sftpgo-upload.cv7abcdefghijklmnopq.po-0102.edi"; left != upload+",po-0101.edi" && left != "po-0101.edi,"+upload {
		t.Fatalf("left in /in: %s", left)
	}
	processed := fake.in("retail", ProcessedDir)
	if len(processed) != 2 || !(strings.HasSuffix(processed[0], "-po-0100.edi") || strings.HasSuffix(processed[1], "-po-0100.edi")) {
		t.Fatalf("in /in/.processed: %v", processed)
	}
	if rejected := fake.in("retail", RejectedDir); len(rejected) != 1 || !strings.HasSuffix(rejected[0], "-refused.edi") {
		t.Fatalf("in /in/.rejected: %v", rejected)
	}
	if strings.Contains(logs.String(), `"file"`) {
		t.Errorf("the name of a partner's file is logged above the debug level (ADR 14):\n%s", logs)
	}
	for _, want := range []string{`"level":"ERROR","msg":"an upload was left in the in folder`, `"user":"retail"`,
		`set aside in /in/.rejected`} {
		if !strings.Contains(logs.String(), want) {
			t.Errorf("no %s in the logs:\n%s", want, logs)
		}
	}
	// The next sweep finds nothing more to do.
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{}) {
		t.Fatalf("second sweep: %+v, %v", report, err)
	}
}

// When the intake still fails, the file stays where it is, for the next sweep.
func TestSweepLeavesTheFileWhenTheIntakeFails(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	in.down = true
	report, err := s.Sweep(t.Context())
	if err == nil || report.Failed != 2 || report.Recorded != 0 {
		t.Fatalf("report %+v, err %v; want two failures", report, err)
	}
	if left := fake.in("retail", "/in"); len(left) != 4 {
		t.Fatalf("left in /in: %v, want every file", left)
	}
}

// A file larger than the intake takes is set aside rather than downloaded again and again.
func TestSweepSetsAsideAFileTooLarge(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	s.MaxSize = 5
	report, err := s.Sweep(t.Context())
	if err != nil || report.Rejected != 2 || len(in.received) != 0 {
		t.Fatalf("report %+v, err %v, received %v", report, err, in.received)
	}
	if rejected := fake.in("retail", RejectedDir); len(rejected) != 2 {
		t.Fatalf("in /in/.rejected: %v", rejected)
	}
}

// Every call is made as the user whose folder it reads, with the key and ".<user>".
func TestSweepActsAsEachUser(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	if _, err := s.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, header := range fake.headers {
		if header != "apikeyid.apikeysecret.retail" && header != "apikeyid.apikeysecret.erp" {
			t.Fatalf("call made with the key %q, not the key and a user", header)
		}
	}
	s.API.Key = []byte("wrong")
	if _, err := s.Sweep(t.Context()); err == nil {
		t.Fatal("a refused key gave no error")
	}
}

// The hook answers even when the intake takes longer than the server's write timeout.
func TestHookAnswersASlowIntakeBeyondTheServerTimeout(t *testing.T) {
	slow := intakeFunc(func(context.Context, Upload) (string, error) {
		time.Sleep(300 * time.Millisecond)
		return "msg-1", nil
	})
	h := &Hook{Intake: slow, Archive: &archive.Memory{}, Username: "sftpgo", Password: []byte("secret")}
	srv := &http.Server{Handler: h, ReadTimeout: 100 * time.Millisecond, WriteTimeout: 100 * time.Millisecond}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	body, contentType := form(t, "retail", "/in/orders.edi", "UNB+UNOA:3'")
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://"+ln.Addr().String()+"/hooks/sftpgo/upload", body)
	req.Header.Set("Content-Type", contentType)
	req.SetBasicAuth("sftpgo", "secret")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("the answer was lost: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
}

// A file recorded but that cannot be moved is tried again with the same key (the api gives the
// same message), then left alone after MaxTries sweeps, with a last error line.
func TestSweepGivesUpOnAFileThatCannotBeMoved(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	fake.moveStatus = http.StatusInternalServerError
	for sweep := 1; sweep <= 3; sweep++ {
		if report, err := s.Sweep(t.Context()); err == nil || report.Failed != 1 {
			t.Fatalf("sweep %d: %+v, %v; want a failure", sweep, report, err)
		}
	}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{}) {
		t.Fatalf("fourth sweep: %+v, %v; want the file left alone", report, err)
	}
	if len(in.received) != 3 || in.received[0].IdempotencyKey != in.received[2].IdempotencyKey {
		t.Fatalf("intake got %d calls; want 3 with one key", len(in.received))
	}
	if strings.Count(logs.String(), "cannot be moved out of it: left alone until a restart") != 1 {
		t.Fatalf("want one line giving up:\n%s", logs)
	}
	if strings.Count(logs.String(), "its hook call having failed: sending it again") != 1 {
		t.Fatalf("want one error line when the file is first found, warnings after:\n%s", logs)
	}
}

// The rule may move the file first (its hook call succeeded after all): a move that finds
// no file counts as done.
func TestSweepCountsAFileTheRuleMovedAsRecorded(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	fake.moveStatus = http.StatusNotFound
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Recorded: 1}) {
		t.Fatalf("report %+v, %v", report, err)
	}
}

// A file whose download is not the size listed is still being written: it is not taken.
func TestSweepSkipsAFileStillBeingWritten(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	f := fake.files["retail"]["/in/po-0100.edi"]
	f.listed = 1000
	fake.files["retail"]["/in/po-0100.edi"] = f
	root := t.TempDir()
	s.Archive = &archive.Filesystem{Root: root}
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{}) || len(in.received) != 0 {
		t.Fatalf("report %+v, %v, received %v", report, err, in.received)
	}
	// Shorter than listed: the archive links no object for it.
	for _, pattern := range []string{"objects/*/*/*", "tmp/*"} {
		if left, _ := filepath.Glob(filepath.Join(root, pattern)); len(left) != 0 {
			t.Fatalf("left in the archive: %v", left)
		}
	}
}

// Names a partner chooses: control characters and backslashes are left in place, a long
// name is shortened in the target so that the move fits, and one sweep takes MaxFiles.
func TestSweepNamesAndLimits(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	old := now.Add(-time.Hour)
	long := strings.Repeat("é", 120) + ".edi" // 244 bytes
	for _, name := range []string{"bad\nname.edi", `a\b.edi`, "bidi‮.edi", long} {
		fake.files["retail"]["/in/"+name] = fakeFile{body: "UNB'", modified: old}
	}
	delete(fake.files["retail"], "/in/refused.edi")
	s.MaxFiles = 1
	for range 3 {
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(in.received) != 3 {
		t.Fatalf("intake got %d files, want 3 over three sweeps of one", len(in.received))
	}
	left := fake.in("retail", "/in")
	for _, name := range []string{"bad\nname.edi", `a\b.edi`} {
		if !slices.Contains(left, name) {
			t.Errorf("%q was taken", name)
		}
	}
	for _, name := range fake.in("retail", ProcessedDir) {
		if len(name) > 200 {
			t.Errorf("a target name of %d bytes", len(name))
		}
	}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// #510: the intake down for more sweeps than MaxTries gives no file up: once it is back, the
// next sweep records them.
func TestSweepGivesNothingUpWhileTheIntakeIsDown(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	in.down = true
	for sweep := 1; sweep <= 5; sweep++ {
		if report, err := s.Sweep(t.Context()); err == nil || report.Failed != 2 {
			t.Fatalf("sweep %d: %+v, %v", sweep, report, err)
		}
	}
	in.down = false
	if report, err := s.Sweep(t.Context()); err != nil || report.Recorded != 1 || report.Rejected != 1 {
		t.Fatalf("the intake back: %+v, %v", report, err)
	}
	if left := fake.in("retail", "/in"); len(left) != 2 { // the fresh upload and the hidden file
		t.Fatalf("left in /in: %v", left)
	}
	if strings.Contains(logs.String(), "left alone") {
		t.Fatalf("a file was given up:\n%s", logs)
	}
}

// When the intake asks to wait (429: the partner's quota), the sweep of that user stops, and
// its files are not downloaded again before the time the intake gave.
func TestSweepWaitsAsTheIntakeAsks(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	in.wait = time.Hour
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Failed: 1}) {
		t.Fatalf("first sweep: %+v, %v; want the first file only", report, err)
	}
	if !strings.Contains(logs.String(), `"waitSeconds":3600`) {
		t.Fatalf("the log does not say the wait:\n%s", logs)
	}
	downloads := func() int {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		n := 0
		for _, c := range fake.calls {
			if strings.HasPrefix(c, "GET /api/v2/user/files ") {
				n++
			}
		}
		return n
	}
	before := downloads()
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{}) || downloads() != before {
		t.Fatalf("a sweep within the hour: %+v, %v, %d downloads", report, err, downloads()-before)
	}
	in.wait = 0
	s.Now = func() time.Time { return now.Add(2 * time.Hour) }
	if report, err := s.Sweep(t.Context()); err != nil || report.Recorded != 2 || report.Rejected != 1 {
		t.Fatalf("after the hour: %+v, %v; want both uploads recorded and the refusal set aside", report, err)
	}
}

// Files that keep failing by themselves go after the others: they do not take the MaxFiles
// places of a sweep for ever.
func TestSweepTakesTheOtherFilesBeforeThoseThatKeepFailing(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	fake.files["retail"]["/in/po-0099.edi"] = fakeFile{body: "UNB+UNOA:3+BROKEN'", modified: now.Add(-time.Hour)}
	fake.failGet = map[string]bool{"/in/po-0099.edi": true}
	s.MaxFiles = 1
	if report, _ := s.Sweep(t.Context()); report.Failed != 1 {
		t.Fatalf("first sweep: %+v; want the broken file tried", report)
	}
	if report, err := s.Sweep(t.Context()); err != nil || report.Recorded != 1 || len(in.received) != 1 {
		t.Fatalf("second sweep: %+v, %v; want the other file recorded", report, err)
	}
}

// What a sweep did not get to (stopped by the intake) is kept: a file given up stays so, and
// is not tried again.
func TestSweepKeepsWhatItGaveUpWhenItStops(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	delete(fake.files["retail"], "/in/refused.edi")
	fake.failMove = map[string]bool{"/in/po-0100.edi": true}
	for range 3 {
		_, _ = s.Sweep(t.Context())
	}
	fake.files["retail"]["/in/po-0200.edi"] = fakeFile{body: "UNB+UNOA:3+NEW'", modified: now.Add(-time.Hour)}
	in.wait = time.Hour
	if report, err := s.Sweep(t.Context()); err != nil || report != (SweepReport{Failed: 1}) {
		t.Fatalf("the sweep did not stop at the intake's 429: %+v, %v", report, err)
	}
	in.wait = 0
	s.Now = func() time.Time { return now.Add(2 * time.Hour) }
	if _, err := s.Sweep(t.Context()); err != nil {
		t.Fatalf("after the wait: %v", err)
	}
	stuck := 0
	for _, u := range in.received {
		if u.FileName == "po-0100.edi" {
			stuck++
		}
	}
	if stuck != 3 || strings.Count(logs.String(), "left alone until a restart") != 1 {
		t.Fatalf("the file given up was sent %d times, want 3:\n%s", stuck, logs)
	}
}

// What a sweep could not see is told (#650): the gateway that gives no folder at all, and the files
// that stay in an in folder for more than a day, whatever keeps them there.
func TestSweepSaysWhatItReadAndWhatStays(t *testing.T) {
	fake, _, s, _ := sweepSetup(t)
	day := now.Add(-25 * time.Hour)
	fake.files["retail"]["/in/order.part"] = fakeFile{body: "a temporary name", modified: day}
	fake.files["retail"]["/in/a\x01b.edi"] = fakeFile{body: "a name that is refused", modified: day}
	fake.files["retail"]["/in/.hidden"] = fakeFile{body: "SFTPGo's own", modified: day}
	if _, err := s.Sweep(t.Context()); err != nil || s.Folders() != (Folders{Listed: 2, Left: 2}) {
		t.Fatalf("%+v, %v; want two users read and two files left", s.Folders(), err)
	}
	s.API.Key = []byte("another.key")
	if _, err := s.Sweep(t.Context()); err == nil || s.Folders() != (Folders{}) {
		t.Fatalf("a key that is refused: %+v, %v", s.Folders(), err)
	}
}
