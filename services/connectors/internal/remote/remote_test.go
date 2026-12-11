package remote

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

var fastRetry = retry.Policy{MaxAttempts: 3, Initial: time.Millisecond, Max: 5 * time.Millisecond}

func dialer(t *testing.T, cfg interface {
	Dialer(func(string) string) (Dialer, error)
}) Dialer {
	t.Helper()
	d, err := cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func put(t *testing.T, a archive.Archive, content string) archive.Ref {
	t.Helper()
	ref, _, err := a.Put(t.Context(), strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	return ref
}

// remoteFiles lists a remote directory as name -> content.
func remoteFiles(t *testing.T, dial Dialer, dir string) map[string]string {
	t.Helper()
	s, closeSession, err := open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSession()
	entries, err := s.List(dir)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, e := range entries {
		if e.Dir {
			continue
		}
		r, err := s.Open(dir + "/" + e.Name)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(r)
		_ = r.Close()
		if err != nil {
			t.Fatal(err)
		}
		files[e.Name] = string(b)
	}
	return files
}

func writeRemote(t *testing.T, dial Dialer, p, content string) {
	t.Helper()
	s, closeSession, err := open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSession()
	w, err := s.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(w, strings.NewReader(content)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestSFTPPushIsIdempotent(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial := dialer(t, cfg)
	a := &archive.Memory{}
	ref := put(t, a, "UNB+UNOC:3+SENDER+RECEIVER'")
	p := &Pusher{Dial: dial, Dir: "/", Archive: a, Retry: fastRetry}

	d, err := p.Push(t.Context(), "orders.edi", ref)
	if err != nil {
		t.Fatal(err)
	}
	if d.RemotePath != "/orders.edi" || d.Size != 27 || d.AlreadyPresent || d.Attempts != 1 {
		t.Fatalf("first push: %+v", d)
	}
	d, err = p.Push(t.Context(), "orders.edi", ref)
	if err != nil || !d.AlreadyPresent {
		t.Fatalf("second push: %+v, %v", d, err)
	}
	files := remoteFiles(t, dial, "/")
	if len(files) != 1 || files["orders.edi"] != "UNB+UNOC:3+SENDER+RECEIVER'" {
		t.Fatalf("remote holds %v, want only orders.edi", files)
	}
}

func TestSFTPPushRetriesAfterInjectedFailure(t *testing.T) {
	cfg, f := startSFTP(t)
	f.failWrites.Store(1)
	a := &archive.Memory{}
	p := &Pusher{Dial: dialer(t, cfg), Dir: "/", Archive: a, Retry: fastRetry}
	d, err := p.Push(t.Context(), "invoic.edi", put(t, a, "content"))
	if err != nil || d.Attempts != 2 {
		t.Fatalf("got %+v, %v; want success on attempt 2", d, err)
	}
}

func TestSFTPPushSurvivesALostRenameReply(t *testing.T) {
	cfg, f := startSFTP(t)
	f.loseRenameAcks.Store(1)
	dial := dialer(t, cfg)
	a := &archive.Memory{}
	p := &Pusher{Dial: dial, Dir: "/", Archive: a, Retry: fastRetry}
	if _, err := p.Push(t.Context(), "desadv.edi", put(t, a, "content")); err != nil {
		t.Fatal(err)
	}
	if files := remoteFiles(t, dial, "/"); len(files) != 1 || files["desadv.edi"] != "content" {
		t.Fatalf("remote holds %v", files)
	}
}

func TestSFTPPushRefusesToOverwriteADifferentFile(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial := dialer(t, cfg)
	writeRemote(t, dial, "/orders.edi", "someone else's file")
	a := &archive.Memory{}
	p := &Pusher{Dial: dial, Dir: "/", Archive: a, Retry: fastRetry}
	d, err := p.Push(t.Context(), "orders.edi", put(t, a, "ours"))
	if !errors.Is(err, ErrConflict) || d.Attempts != 1 {
		t.Fatalf("got %+v, %v; want ErrConflict without retry", d, err)
	}
}

func TestSFTPRejectsAnUnknownHostKey(t *testing.T) {
	cfg, _ := startSFTP(t)
	cfg.HostKeyFingerprint = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	a := &archive.Memory{}
	p := &Pusher{Dial: dialer(t, cfg), Dir: "/", Archive: a, Retry: fastRetry}
	_, err := p.Push(t.Context(), "orders.edi", put(t, a, "x"))
	if err == nil || !strings.Contains(err.Error(), "host key mismatch") {
		t.Fatalf("got %v, want a host key mismatch", err)
	}
}

func TestSFTPConfigRequiresHostKeyVerification(t *testing.T) {
	cfg, _ := startSFTP(t)
	cfg.HostKeyFingerprint = ""
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "host key") {
		t.Fatalf("got %v", err)
	}
}

func TestPushRejectsPathsInNames(t *testing.T) {
	p := &Pusher{}
	for _, name := range []string{"", "..", "../etc/passwd", `a\b`, "a\nb"} {
		if _, err := p.Push(t.Context(), name, archive.Ref(strings.Repeat("0", 64))); err == nil {
			t.Errorf("name %q accepted", name)
		}
	}
}

// Several replicas poll the same endpoint at once: each file is delivered exactly once.
func TestSFTPPollDeliversEachFileOnceAcrossReplicas(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial := dialer(t, cfg)
	for _, name := range []string{"a.edi", "b.edi", "c.txt", ".d.edi.part"} {
		writeRemote(t, dial, "/"+name, "content of "+name)
	}
	a := &archive.Memory{}
	leases := &lease.Memory{}
	var mu sync.Mutex
	delivered := map[string]int{}
	var skipped atomic.Int32
	var wg sync.WaitGroup
	for replica := range 4 {
		wg.Go(func() {
			p := &Poller{
				Endpoint: "partner-1", Dial: dial, Dir: "/", Pattern: "*.edi", Archive: a, Leases: leases,
				Owner: "replica-" + string(rune('a'+replica)), LeaseTTL: time.Second,
				Deliver: func(_ context.Context, r Received) error {
					mu.Lock()
					defer mu.Unlock()
					delivered[r.RemotePath]++
					return nil
				},
			}
			for range 5 {
				if _, err := p.PollOnce(t.Context()); errors.Is(err, lease.ErrHeld) {
					skipped.Add(1)
				} else if err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
	if len(delivered) != 2 || delivered["/a.edi"] != 1 || delivered["/b.edi"] != 1 {
		t.Fatalf("deliveries %v, want a.edi and b.edi once each", delivered)
	}
	files := remoteFiles(t, dial, "/")
	if _, ok := files["c.txt"]; !ok || len(files) != 2 {
		t.Fatalf("remote holds %v, want c.txt and the hidden part file", files)
	}
}

func TestPollKeepsTheFileWhenDeliveryFails(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial := dialer(t, cfg)
	writeRemote(t, dial, "/a.edi", "a")
	fail := true
	p := &Poller{
		Endpoint: "partner-1", Dial: dial, Dir: "/", Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error {
			if fail {
				return errors.New("queue unavailable")
			}
			return nil
		},
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("first poll took %v, %v; want only an observation", got, err)
	}
	if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 0 {
		t.Fatalf("got %v, %v; want the delivery error", got, err)
	}
	fail = false
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 1 {
		t.Fatalf("got %v, %v; want the file on the next poll", got, err)
	}
}

// A file the intake refuses for good (over the partner's size, #398) is that file's problem: it
// stays in place, is not downloaded again until it changes, and the poller goes on with the
// others instead of stopping on a permanent error.
func TestPollLeavesAFileRefusedForGoodAndGoesOn(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial := dialer(t, cfg)
	writeRemote(t, dial, "/big.edi", "too large for this partner")
	writeRemote(t, dial, "/ok.edi", "fine")
	var offered []string
	p := &Poller{
		Endpoint: "partner-1", Dial: dial, Dir: "/", Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(_ context.Context, r Received) error {
			offered = append(offered, path.Base(r.RemotePath))
			if path.Base(r.RemotePath) == "big.edi" {
				return retry.Permanent(fmt.Errorf("%w: intake answered 413", ErrRefused))
			}
			return nil
		},
	}
	if _, err := p.PollOnce(t.Context()); err != nil {
		t.Fatalf("first poll: %v; want only an observation", err)
	}
	got, err := p.PollOnce(t.Context())
	if len(got) != 1 || err == nil || !strings.Contains(err.Error(), "/big.edi: refused, left in place until it changes") {
		t.Fatalf("got %v, %v; want ok.edi taken and big.edi reported", got, err)
	}
	// Run stops only on a permanent error of the poll itself: this one must not look like one.
	if retry.IsPermanent(err) {
		t.Fatalf("a file refused for good made the poll's error permanent: %v", err)
	}

	if _, err := p.PollOnce(t.Context()); err != nil {
		t.Fatalf("third poll: %v; want the refused file left alone", err)
	}
	if !slices.Equal(offered, []string{"big.edi", "ok.edi"}) {
		t.Fatalf("offered %v; want each file once", offered)
	}
	if files := remoteFiles(t, dial, "/"); len(files) != 1 || files["big.edi"] == "" {
		t.Fatalf("remote files %v; want big.edi left in place", files)
	}
	// An hour later it is tried again, whether or not it changed: a limit may have been raised.
	p.now = func() time.Time { return time.Now().Add(RefusedRetry) }
	_, _ = p.PollOnce(t.Context())
	if !slices.Equal(offered, []string{"big.edi", "ok.edi", "big.edi"}) {
		t.Fatalf("offered %v; want big.edi offered again after an hour", offered)
	}
	p.now = nil
	// Once the partner sends it again, changed, it is taken again.
	s, closeSession, err := open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Remove("/big.edi"); err != nil {
		t.Fatal(err)
	}
	closeSession()
	writeRemote(t, dial, "/big.edi", "smaller now")
	for range 2 {
		_, _ = p.PollOnce(t.Context())
	}
	if !slices.Equal(offered, []string{"big.edi", "ok.edi", "big.edi", "big.edi"}) {
		t.Fatalf("offered %v; want big.edi offered again once changed", offered)
	}
}

// A refusal that is not of the file (a token refused: an error of the endpoint) is permanent for
// the poll, as before: the poller stops and says why, rather than park every file.
func TestPollStopsOnARefusalThatIsNotTheFiles(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial := dialer(t, cfg)
	writeRemote(t, dial, "/a.edi", "a")
	p := &Poller{
		Endpoint: "partner-1", Dial: dial, Dir: "/", Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error {
			return retry.Permanent(errors.New("intake answered 401"))
		},
		TakeUnstable: true,
	}
	if _, err := p.PollOnce(t.Context()); !retry.IsPermanent(err) {
		t.Fatalf("PollOnce() = %v; want a permanent error", err)
	}
}

func TestFTPSPushAndPollWithMove(t *testing.T) {
	cfg, fs := startFTPS(t)
	if err := fs.MkdirAll("/out/done", 0o755); err != nil {
		t.Fatal(err)
	}
	dial := dialer(t, cfg)
	a := &archive.Memory{}
	ref := put(t, a, "UNH+1+ORDERS:D:96A:UN'")
	pusher := &Pusher{Dial: dial, Dir: "/out", Archive: a, Retry: fastRetry}
	if _, err := pusher.Push(t.Context(), "orders.edi", ref); err != nil {
		t.Fatal(err)
	}
	if d, err := pusher.Push(t.Context(), "orders.edi", ref); err != nil || !d.AlreadyPresent {
		t.Fatalf("second push: %+v, %v", d, err)
	}

	received := &archive.Memory{}
	var refs []archive.Ref
	poller := &Poller{
		Endpoint: "partner-2", Dial: dial, Dir: "/out", MoveTo: "/out/done", Archive: received,
		Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(_ context.Context, r Received) error { refs = append(refs, r.Ref); return nil },
	}
	for range 2 { // the first poll only observes the file
		if _, err := poller.PollOnce(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(refs) != 1 || refs[0] != ref {
		t.Fatalf("delivered %v, want %s", refs, ref)
	}
	r, err := received.Get(t.Context(), ref)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(r); !bytes.Equal(b, []byte("UNH+1+ORDERS:D:96A:UN'")) {
		t.Fatalf("archived %q", b)
	}
	files := remoteFiles(t, dial, "/out/done")
	if len(files) != 1 {
		t.Fatalf("done folder holds %v", files)
	}
	for name := range files {
		if !strings.HasSuffix(name, "-"+string(ref[:12])+"-orders.edi") {
			t.Fatalf("moved as %q, want a time and reference prefix", name)
		}
	}
}

func TestFTPConfigValidation(t *testing.T) {
	cfg, _ := startFTPS(t)
	cfg.TLS = "maybe"
	if err := cfg.Validate(); err == nil {
		t.Fatal("unknown TLS mode accepted")
	}
	cfg.TLS = FTPPlaintext
	if _, err := cfg.Dialer(testEnv); err == nil {
		t.Fatal("caFile without TLS accepted")
	}
}
