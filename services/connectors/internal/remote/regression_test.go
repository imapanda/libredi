package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"

	"github.com/pkg/sftp"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// fake is an in-memory Session with hooks, for failures a real server cannot be made to
// produce on demand.
type fake struct {
	mu    sync.Mutex
	files map[string]string
	mtime map[string]time.Time
	// cut serves only the first n bytes of every download and fails its Close, like an
	// FTP data connection closed early (426).
	cut int
	// lie makes List report this size for every file, with a clean transfer.
	lie int64
	// onStat runs before every Stat, to change a file between the listing and the end.
	onStat func(f *fake, p string)
	// consumeOnRename deletes the target right after a rename, as a fast partner would.
	consumeOnRename bool
}

func newFake(files map[string]string) *fake {
	f := &fake{files: map[string]string{}, mtime: map[string]time.Time{}}
	for p, c := range files {
		f.files[p], f.mtime[p] = c, time.Unix(1_700_000_000, 0)
	}
	return f
}

func (f *fake) dial(context.Context) (Session, error) { return f, nil }

func (f *fake) List(dir string) ([]Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []Entry
	for p, c := range f.files {
		if strings.HasPrefix(p, dir+"/") && !strings.Contains(p[len(dir)+1:], "/") {
			size := int64(len(c))
			if f.lie != 0 {
				size = f.lie
			}
			out = append(out, Entry{Name: p[len(dir)+1:], Size: size, ModTime: f.mtime[p]})
		}
	}
	return out, nil
}

func (f *fake) Stat(p string) (Entry, error) {
	if f.onStat != nil {
		f.onStat(f, p)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.files[p]
	if !ok {
		return Entry{}, fs.ErrNotExist
	}
	size := int64(len(c))
	if f.lie != 0 {
		size = f.lie
	}
	return Entry{Name: p, Size: size, ModTime: f.mtime[p]}, nil
}

type cutReader struct {
	io.Reader
	err error
}

func (c cutReader) Close() error { return c.err }

func (f *fake) Open(p string) (io.ReadCloser, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.files[p]
	if !ok {
		return nil, fs.ErrNotExist
	}
	if f.cut > 0 && f.cut < len(c) {
		return cutReader{strings.NewReader(c[:f.cut]), errors.New("426 connection closed; transfer aborted")}, nil
	}
	return cutReader{strings.NewReader(c), nil}, nil
}

type fakeWriter struct {
	f *fake
	p string
	b strings.Builder
}

func (w *fakeWriter) Write(b []byte) (int, error) { return w.b.Write(b) }
func (w *fakeWriter) Close() error {
	w.f.mu.Lock()
	defer w.f.mu.Unlock()
	w.f.files[w.p], w.f.mtime[w.p] = w.b.String(), time.Now()
	return nil
}

func (f *fake) Create(p string) (io.WriteCloser, error) { return &fakeWriter{f: f, p: p}, nil }

func (f *fake) Rename(from, to string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.files[from]
	if !ok {
		return fs.ErrNotExist
	}
	delete(f.files, from)
	if !f.consumeOnRename {
		f.files[to], f.mtime[to] = c, f.mtime[from]
	}
	return nil
}

func (f *fake) Remove(p string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.files[p]; !ok {
		return fs.ErrNotExist
	}
	delete(f.files, p)
	return nil
}

func (f *fake) Close() error { return nil }

func (f *fake) has(p string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.files[p]
	return ok
}

func fakePoller(f *fake, delivered *[]Received) *Poller {
	return &Poller{
		Endpoint: "partner", Dial: f.dial, Dir: "/out", Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(_ context.Context, r Received) error { *delivered = append(*delivered, r); return nil },
	}
}

// Review finding 1: a cut FTP transfer ends with EOF; only Close reports it. The file must
// not be delivered nor removed.
func TestPollRefusesATruncatedTransfer(t *testing.T) {
	for name, f := range map[string]*fake{
		"close reports the cut":   func() *fake { f := newFake(map[string]string{"/out/a.edi": "0123456789"}); f.cut = 4; return f }(),
		"fewer bytes than listed": func() *fake { f := newFake(map[string]string{"/out/a.edi": "0123"}); f.lie = 10; return f }(),
	} {
		t.Run(name, func(t *testing.T) {
			var delivered []Received
			p := fakePoller(f, &delivered)
			p.TakeUnstable = true
			if _, err := p.PollOnce(t.Context()); err == nil {
				t.Fatal("no error for a truncated download")
			}
			if len(delivered) != 0 || !f.has("/out/a.edi") {
				t.Fatalf("delivered %v, file kept: %v", delivered, f.has("/out/a.edi"))
			}
		})
	}
}

// Review finding 2: a file written under its final name is only taken once stable, and is
// left alone if it changes while being read.
func TestPollWaitsForAStableFile(t *testing.T) {
	f := newFake(map[string]string{"/out/a.edi": "part"})
	var delivered []Received
	p := fakePoller(f, &delivered)
	poll := func() {
		t.Helper()
		if _, err := p.PollOnce(t.Context()); err != nil && !strings.Contains(err.Error(), "changed while being read") {
			t.Fatal(err)
		}
	}
	poll() // first sighting
	f.mu.Lock()
	f.files["/out/a.edi"], f.mtime["/out/a.edi"] = "partial", time.Unix(1_700_000_060, 0)
	f.mu.Unlock()
	poll() // grew since: still not stable
	if len(delivered) != 0 {
		t.Fatalf("took a growing file: %v", delivered)
	}
	// Stable across two polls, but the partner appends again during the download.
	grow := true
	f.onStat = func(f *fake, p string) {
		if grow {
			grow = false
			f.mu.Lock()
			f.files[p], f.mtime[p] = "partial and more", time.Unix(1_700_000_120, 0)
			f.mu.Unlock()
		}
	}
	poll()
	if len(delivered) != 0 || !f.has("/out/a.edi") {
		t.Fatalf("took a file that changed during the download: %v", delivered)
	}
	f.onStat = nil
	poll() // new size seen once
	poll() // stable: taken
	if len(delivered) != 1 || delivered[0].Size != int64(len("partial and more")) || f.has("/out/a.edi") {
		t.Fatalf("delivered %v", delivered)
	}
}

// Review finding 3: once the rename succeeded, the push is delivered, even if the partner
// takes the file before the confirmation.
func TestPushCountsASuccessfulRenameAsDelivered(t *testing.T) {
	f := newFake(nil)
	f.consumeOnRename = true
	a := &archive.Memory{}
	p := &Pusher{Dial: f.dial, Dir: "/in", Archive: a, Retry: fastRetry}
	d, err := p.Push(t.Context(), "orders.edi", put(t, a, "content"))
	if err != nil || d.Attempts != 1 {
		t.Fatalf("got %+v, %v; want one delivered attempt", d, err)
	}
}

// Review finding 4: temporary names are unique and created exclusively, so concurrent or
// retried uploads never truncate each other, and failures leave no temporary file.
func TestSFTPConcurrentPushesAndFailuresLeaveOneCleanFile(t *testing.T) {
	cfg, f := startSFTP(t)
	dial := dialer(t, cfg)
	a := &archive.Memory{}
	ref := put(t, a, strings.Repeat("UNH+1+ORDERS'", 1000))
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			p := &Pusher{Dial: dial, Dir: "/", Archive: a, Retry: fastRetry}
			if _, err := p.Push(t.Context(), "orders.edi", ref); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	f.failRenames.Store(10)
	p := &Pusher{Dial: dial, Dir: "/", Archive: a, Retry: fastRetry}
	if _, err := p.Push(t.Context(), "other.edi", ref); err == nil {
		t.Fatal("rename failures not reported")
	}
	files := remoteFiles(t, dial, "/")
	if len(files) != 1 || len(files["orders.edi"]) != 13000 {
		names := make([]string, 0, len(files))
		for n := range files {
			names = append(names, n)
		}
		t.Fatalf("remote holds %v, want only orders.edi", names)
	}

	s, closeSession, err := open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSession()
	if _, err := s.Create("/orders.edi"); err == nil {
		t.Fatal("Create replaced an existing file")
	}
}

// Review finding 7: a wrong password is not retried (it could lock the account).
func TestSFTPAuthenticationFailureIsPermanent(t *testing.T) {
	cfg, _ := startSFTP(t)
	d, err := cfg.Dialer(func(string) string { return "wrong" })
	if err != nil {
		t.Fatal(err)
	}
	a := &archive.Memory{}
	res, err := (&Pusher{Dial: d, Dir: "/", Archive: a, Retry: fastRetry}).Push(t.Context(), "x.edi", put(t, a, "x"))
	if err == nil || res.Attempts != 1 || !retry.IsPermanent(err) {
		t.Fatalf("got %+v, %v; want one permanent failure", res, err)
	}
}

// failingArchive gives err the first times it is asked for a file, then the file.
type failingArchive struct {
	archive.Memory
	err    error
	times  int
	midway bool // the error comes after the first bytes
}

func (a *failingArchive) Get(ctx context.Context, ref archive.Ref) (io.ReadCloser, error) {
	if a.times--; a.times >= 0 {
		if a.midway {
			return io.NopCloser(io.MultiReader(strings.NewReader("con"), iotest.ErrReader(a.err))), nil
		}
		return nil, a.err
	}
	return a.Memory.Get(ctx, ref)
}

// An archive that does not answer may come back: the push is tried again. A file it does not have,
// or a damaged one, will not change: one attempt, and nothing is left at the partner's.
func TestPushTriesAgainWhenTheArchiveDoesNotAnswerOnly(t *testing.T) {
	a := &failingArchive{err: fmt.Errorf("%w: volume not mounted", archive.ErrUnavailable), times: 2}
	ref := put(t, a, "content")
	f := newFake(nil)
	p := &Pusher{Dial: f.dial, Dir: "/in", Archive: a, Retry: fastRetry}
	if d, err := p.Push(t.Context(), "orders.edi", ref); err != nil || d.Attempts != 3 || !f.has("/in/orders.edi") {
		t.Fatalf("an archive back at the third attempt: %+v, %v", d, err)
	}

	a.times, a.midway = 1, true
	if d, err := p.Push(t.Context(), "midway.edi", ref); err != nil || d.Attempts != 2 || f.files["/in/midway.edi"] != "content" {
		t.Fatalf("an archive that failed in the middle of the file: %+v, %v", d, err)
	}

	a.err, a.times, a.midway = fmt.Errorf("%w: %s", archive.ErrNotFound, ref), 9, false
	if d, err := p.Push(t.Context(), "missing.edi", ref); !retry.IsPermanent(err) || d.Attempts != 1 {
		t.Fatalf("a missing file: %+v, %v, want one permanent failure", d, err)
	}

	folder := &archive.Filesystem{Root: t.TempDir()}
	ref = put(t, folder, "UNB+UNOA:3+SENDER+RECIPIENT'")
	stored := filepath.Join(folder.Root, "objects", string(ref[:2]), string(ref[2:4]), string(ref))
	if err := os.Chmod(stored, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stored, []byte("UNB+UNOA:3+SENDER+RECIPI"), 0o600); err != nil {
		t.Fatal(err)
	}
	p.Archive = folder
	if d, err := p.Push(t.Context(), "damaged.edi", ref); !retry.IsPermanent(err) || !errors.Is(err, archive.ErrCorrupted) || d.Attempts != 1 {
		t.Fatalf("a damaged file: %+v, %v, want one permanent failure", d, err)
	}
	if f.has("/in/missing.edi") || f.has("/in/damaged.edi") {
		t.Fatal("a file the archive could not give whole is at the partner's")
	}
}

// The same with the archive of the service, whose error holds the system's: a folder that is not there
// is not a folder that the partner does not have.
func TestPushWaitsForAnArchiveWhoseVolumeWent(t *testing.T) {
	a := &archive.Filesystem{Root: filepath.Join(t.TempDir(), "archive")}
	ref := put(t, a, "content")
	if err := os.Rename(a.Root, a.Root+".gone"); err != nil {
		t.Fatal(err)
	}
	f := newFake(nil)
	p := &Pusher{Dial: f.dial, Dir: "/in", Archive: a, Retry: fastRetry}
	d, err := p.Push(t.Context(), "orders.edi", ref)
	if !errors.Is(err, archive.ErrUnavailable) || retry.IsPermanent(err) || d.Attempts < 2 {
		t.Fatalf("without the volume: %+v, %v, want several attempts and no permanent failure", d, err)
	}
	if err := os.Rename(a.Root+".gone", a.Root); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Push(t.Context(), "orders.edi", ref); err != nil || !f.has("/in/orders.edi") {
		t.Fatalf("with the volume back: %v", err)
	}
}

// Review finding 6: a server that accepts the connection and never answers does not block
// the dial beyond the timeout.
func TestSFTPHandshakeIsBounded(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer func() { _ = c.Close() }()
		}
	}()
	cfg := SFTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "u", Password: secret.Ref{Env: "TEST_PASSWORD"},
		HostKeyFingerprint: "SHA256:x", Timeout: config.Duration(200 * time.Millisecond)}
	d := dialer(t, cfg)
	start := time.Now()
	if _, err := d(t.Context()); err == nil {
		t.Fatal("handshake with a silent server succeeded")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("handshake took %v", elapsed)
	}
}

func TestClassifyMarksUnfixableErrorsPermanent(t *testing.T) {
	permanent := []error{
		&textproto.Error{Code: 530, Msg: "Login incorrect"},
		notExist(&textproto.Error{Code: 550, Msg: "No such file"}),
		&sftp.StatusError{Code: uint32(sftp.ErrSSHFxPermissionDenied)},
		fmt.Errorf("ssh: handshake failed: %w", ErrHostKey),
		fs.ErrNotExist,
		errors.New("ssh: handshake failed: ssh: disconnect, reason 2: Too many authentication failures"),
	}
	for _, err := range permanent {
		if !retry.IsPermanent(classify(err)) {
			t.Errorf("%v: not permanent", err)
		}
	}
	for _, err := range []error{&textproto.Error{Code: 421, Msg: "busy"}, io.ErrUnexpectedEOF, context.DeadlineExceeded} {
		if retry.IsPermanent(classify(err)) {
			t.Errorf("%v: permanent", err)
		}
	}
	if !errors.Is(notExist(&textproto.Error{Code: 550}), fs.ErrNotExist) {
		t.Error("550 is not fs.ErrNotExist")
	}
}

// Refused logins are an hour apart for all the replicas together, which would lock the partner's account
// otherwise; and the files come in within the hour once the partner has fixed it.
func TestReplicasShareTheTriesOfARefusedLogin(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake(map[string]string{"/in/a.edi": "UNB+1'"})
		var logins, received atomic.Int32
		var fixed atomic.Bool
		leases := &lease.Memory{}
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		for _, replica := range []string{"r1", "r2", "r3"} {
			p := &Poller{Endpoint: "e", Dir: "/in", Archive: &archive.Memory{}, Leases: leases, Owner: replica, RefusedPause: time.Hour,
				Dial: func(ctx context.Context) (Session, error) {
					if !fixed.Load() {
						logins.Add(1)
						return nil, retry.Permanent(ErrAuthentication)
					}
					return f.dial(ctx)
				},
				Deliver: func(context.Context, Received) error { received.Add(1); return nil }}
			wg.Go(func() {
				if err := p.Run(ctx, 5*time.Minute, func(err error) {
					if !retry.IsPermanent(err) {
						t.Errorf("told of %v, want a refusal", err)
					}
				}); err != nil {
					t.Errorf("Run ended: %v", err)
				}
			})
		}
		time.Sleep(10*time.Hour + 30*time.Minute)
		// One an hour, and one for each replica that starts, within its interval.
		if n := logins.Load(); n < 10 || n > 13 {
			t.Errorf("%d refused logins in ten hours and a half", n)
		}
		fixed.Store(true)
		time.Sleep(90 * time.Minute)
		stop()
		wg.Wait()
		if received.Load() != 1 {
			t.Errorf("%d files received once the login works", received.Load())
		}
	})
}

// droppingServer loses its connection in the middle of each upload while down: nothing can be removed
// then.
type droppingServer struct {
	*fake
	down bool
}

func (d *droppingServer) Create(p string) (io.WriteCloser, error) {
	w, err := d.fake.Create(p)
	if d.down {
		_ = w.Close() // the partner has the file, as far as it came
		return cutWriter{}, nil
	}
	return w, err
}

func (d *droppingServer) Remove(p string) error {
	if d.down {
		return net.ErrClosed
	}
	return d.fake.Remove(p)
}

type cutWriter struct{}

func (cutWriter) Write([]byte) (int, error) { return 0, net.ErrClosed }
func (cutWriter) Close() error              { return net.ErrClosed }

// What the tries of an outage leave on the partner's server goes with the first one that works.
func TestUploadsThatWereCutLeaveNothing(t *testing.T) {
	d := &droppingServer{fake: newFake(nil), down: true}
	a := &archive.Memory{}
	ref, _, err := a.Put(t.Context(), strings.NewReader("UNB+1'"))
	if err != nil {
		t.Fatal(err)
	}
	p := &Pusher{Dial: func(context.Context) (Session, error) { return d, nil }, Dir: "/out", Archive: a, Retry: fastRetry}
	for range 3 {
		if _, err := p.Push(t.Context(), "a.edi", ref); err == nil {
			t.Fatal("pushed to a server that drops every upload")
		}
	}
	if parts, _ := d.List("/out"); len(parts) < 3 {
		t.Fatalf("the test leaves no temporary files: %v", parts)
	}
	d.down = false
	if _, err := p.Push(t.Context(), "a.edi", ref); err != nil {
		t.Fatal(err)
	}
	if files, _ := d.List("/out"); len(files) != 1 || files[0].Name != "a.edi" {
		t.Errorf("left at the partner's: %v", files)
	}
}

// An account that may not remove files does not make every delivery ask for it again.
func TestWhatAServerRefusesToRemoveIsForgotten(t *testing.T) {
	for name, refusal := range map[string]error{"not allowed": fs.ErrPermission, "another failure": &sftp.StatusError{Code: uint32(sftp.ErrSSHFxFailure)}} {
		t.Run(name, func(t *testing.T) {
			s := &refusingServer{fake: newFake(nil), refusal: refusal}
			p := &Pusher{}
			for i := range 200 {
				p.leave(s, fmt.Sprintf("/out/.%d.part", i), 0)
			}
			for range 30 { // as many sessions
				p.clear(s)
			}
			if len(p.left) != 0 || s.asked > 200*maxLeftTries {
				t.Errorf("%d files still remembered after %d removals", len(p.left), s.asked)
			}
			before := s.asked
			p.clear(s)
			if s.asked != before {
				t.Errorf("%d more removals", s.asked-before)
			}
		})
	}
}

type refusingServer struct {
	*fake
	refusal error
	asked   int
}

func (r *refusingServer) Remove(string) error { r.asked++; return r.refusal }

func TestRunStopsOnAPermanentConnectionFailure(t *testing.T) {
	cfg, _ := startSFTP(t)
	d, err := cfg.Dialer(func(string) string { return "wrong" })
	if err != nil {
		t.Fatal(err)
	}
	p := &Poller{Endpoint: "e", Dial: d, Dir: "/", Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error { return nil }}
	var reported int
	done := make(chan error, 1)
	go func() { done <- p.Run(t.Context(), time.Millisecond, func(error) { reported++ }) }()
	select {
	case err := <-done:
		if !retry.IsPermanent(err) || reported != 1 {
			t.Fatalf("got %v after %d reports", err, reported)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run kept polling with a wrong password")
	}
}
