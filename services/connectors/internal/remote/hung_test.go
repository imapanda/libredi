package remote

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"path"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// scriptedFTP answers each FTP command through answer, which may return "" for the usual answer, or
// "-" for none; files are those of every folder, each with its content. It counts the commands.
type scriptedFTP struct {
	files  map[string]string
	answer func(verb, arg string) string

	mu    sync.Mutex
	count map[string]int
}

func (f *scriptedFTP) commands(verb string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.count[verb]
}

func (f *scriptedFTP) start(t *testing.T) FTPConfig {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	f.count = map[string]int{}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	return FTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi", TLS: FTPPlaintext,
		Password: secret.Ref{Env: "TEST_PASSWORD"}, Timeout: connconfig.Duration(5 * time.Second)}
}

func (f *scriptedFTP) serve(c net.Conn) {
	defer func() { _ = c.Close() }()
	data, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return
	}
	defer func() { _ = data.Close() }()
	say := func(format string, args ...any) { _, _ = fmt.Fprintf(c, format+"\r\n", args...) }
	send := func(content string) {
		d, err := data.Accept()
		if err != nil {
			return
		}
		say("150 here it comes")
		_, _ = io.WriteString(d, content)
		_ = d.Close()
		say("226 done")
	}
	say("220 ready")
	in := bufio.NewScanner(c)
	for in.Scan() {
		verb, arg, _ := strings.Cut(in.Text(), " ")
		verb = strings.ToUpper(verb)
		f.mu.Lock()
		f.count[verb]++
		f.mu.Unlock()
		if f.answer != nil {
			if a := f.answer(verb, arg); a == "-" {
				continue
			} else if a != "" {
				say("%s", a)
				continue
			}
		}
		content, known := f.files[path.Base(arg)]
		switch verb {
		case "USER":
			say("331 password")
		case "PASS":
			say("230 in")
		case "FEAT":
			say("211-features\r\n MDTM\r\n SIZE\r\n211 end")
		case "TYPE", "OPTS":
			say("200 ok")
		case "EPSV":
			say("229 passive (|||%d|)", data.Addr().(*net.TCPAddr).Port)
		case "LIST":
			var b strings.Builder
			for name, content := range f.files {
				_, _ = fmt.Fprintf(&b, "-rw-r--r-- 1 edi edi %d Jan 15 2026 %s\r\n", len(content), name)
			}
			send(b.String())
		case "SIZE", "MDTM", "RETR", "DELE":
			switch {
			case !known:
				say("550 no such file")
			case verb == "SIZE":
				say("213 %d", len(content))
			case verb == "MDTM":
				say("213 20260115120102")
			case verb == "RETR":
				send(content)
			default:
				say("250 deleted")
			}
		default:
			say("502 no")
		}
	}
}

func testPoller(dial Dialer, deliver func(Received) error) *Poller {
	return &Poller{Endpoint: "test/partner", Dial: dial, Dir: "/in", TakeUnstable: true, Archive: &archive.Memory{},
		Leases: &lease.Memory{}, Owner: "r1", Deliver: func(_ context.Context, r Received) error { return deliver(r) }}
}

// An FTP server without MLST is asked for each file, not for its folder: one listing a poll,
// however many files it takes (#725). A file that changes while it is read is still left.
func TestAnFTPServerWithoutMLSTIsListedOnce(t *testing.T) {
	f := &scriptedFTP{files: map[string]string{}}
	for i := range 40 {
		f.files[fmt.Sprintf("po-%02d.edi", i)] = fmt.Sprintf("UNB+%d'", i)
	}
	var mu sync.Mutex
	asked := 0
	f.answer = func(verb, arg string) string {
		mu.Lock()
		defer mu.Unlock()
		if verb == "MDTM" && strings.HasSuffix(arg, "po-07.edi") {
			if asked++; asked > 1 {
				return "213 20260115130000" // written again since the download began
			}
		}
		return ""
	}
	dial, err := f.start(t).Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	got, err := testPoller(dial, func(Received) error { return nil }).PollOnce(t.Context())
	if err == nil || !strings.Contains(err.Error(), "po-07.edi") || len(got) != 39 {
		t.Fatalf("took %d files, %v; want all but the one that changed", len(got), err)
	}
	if n := f.commands("LIST"); n != 1 {
		t.Errorf("the folder was listed %d times", n)
	}
	if n := f.commands("DELE"); n != 39 {
		t.Errorf("%d files removed", n)
	}
}

// An odd answer on which a library panics is the failure of its endpoint, in a poll as in a push.
func TestAPanicIsTheFailureOfItsEndpoint(t *testing.T) {
	f := &scriptedFTP{files: map[string]string{}, answer: func(verb, _ string) string {
		return map[string]string{"EPSV": "500 no", "PASV": "227 )("}[verb]
	}}
	dial, err := f.start(t).Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	var panicked *obs.PanicError
	if _, err := testPoller(dial, func(Received) error { return nil }).PollOnce(t.Context()); !errors.As(err, &panicked) {
		t.Errorf("poll: %v, want the panic as an error", err)
	}
	s, err := dial(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	w, err := s.Create("/in/po.edi")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(w, "UNB'")
	if err := w.Close(); !errors.As(err, &panicked) {
		t.Errorf("push: %v, want the panic as an error", err)
	}
}

// #676: the data connections of a server the egress policy allows by its name go to the address of
// its control connection, which the policy accepted; they are not refused as an internal address.
func TestAnFTPServerAllowedByNameTransfers(t *testing.T) {
	policy, err := egress.ParseAllow([]string{"localhost"})
	if err != nil {
		t.Fatal(err)
	}
	egress.SetDefault(policy)
	t.Cleanup(egress.Reset)
	cfg := (&scriptedFTP{files: map[string]string{"po.edi": "UNB'"}}).start(t)
	cfg.Host = "localhost"
	dial, err := cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := testPoller(dial, func(Received) error { return nil }).PollOnce(t.Context()); err != nil || len(got) != 1 {
		t.Fatalf("took %d files, %v", len(got), err)
	}
	cfg.Host = "127.0.0.1" // the same server, by an address the policy does not allow
	dial, err = cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dial(t.Context()); !errors.Is(err, egress.ErrForbidden) {
		t.Fatalf("by its address: %v, want it refused", err)
	}
}

// hungFiles is an SFTP server whose process hangs: on the listing, for ever.
type hungFiles struct {
	sftp.Handlers
	entered chan struct{}
	release chan struct{}
}

func (h *hungFiles) Filelist(*sftp.Request) (sftp.ListerAt, error) {
	h.entered <- struct{}{}
	<-h.release
	return nil, io.EOF
}

// A server whose sftp process hangs while its sshd goes on answering does not hold a poll past its
// limit, nor its lease: the connection is closed, without waiting for the channel to end (#725).
func TestAHungSFTPServerDoesNotHoldAPoll(t *testing.T) {
	mem := sftp.InMemHandler()
	h := &hungFiles{entered: make(chan struct{}, 1), release: make(chan struct{})}
	t.Cleanup(func() { close(h.release) })
	cfg := startSFTPWith(t, sftp.Handlers{FileGet: mem.FileGet, FilePut: mem.FilePut, FileCmd: mem.FileCmd, FileList: h})
	cfg.Timeout = connconfig.Duration(300 * time.Millisecond) // keepalives every 100 ms: the connection is never idle
	dial, err := cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	leases := &lease.Memory{}
	p := testPoller(dial, func(Received) error { return nil })
	p.Leases, p.PollTimeout = leases, 1500*time.Millisecond
	done := make(chan error, 1)
	go func() { _, err := p.PollOnce(t.Context()); done <- err }()
	select {
	case <-h.entered:
	case err := <-done:
		t.Fatalf("the poll ended before the listing: %v", err)
	}
	select {
	case err := <-done:
		if err == nil || retry.IsPermanent(err) {
			t.Fatalf("got %v, want a failure of the poll", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the poll is held past its limit")
	}
	if ok, err := leases.Acquire(t.Context(), "remote:test/partner", "r2", time.Minute); err != nil || !ok {
		t.Errorf("another replica cannot take the endpoint: %v, %v", ok, err)
	}
}

// Each request has a time limit of its own, long before that of the poll or the delivery.
func TestARequestWithoutAnAnswerEndsTheSession(t *testing.T) {
	limit, transfer := requestLimit, transferLimit
	requestLimit, transferLimit = 500*time.Millisecond, 500*time.Millisecond
	t.Cleanup(func() { requestLimit, transferLimit = limit, transfer })
	for name, ask := range map[string]func(Session) error{
		"list": func(s Session) error { _, err := s.List("/"); return err },
		"stat": func(s Session) error { _, err := s.Stat("/a.edi"); return err },
	} {
		t.Run(name, func(t *testing.T) {
			mem := sftp.InMemHandler()
			h := &hungFiles{entered: make(chan struct{}, 1), release: make(chan struct{})}
			t.Cleanup(func() { close(h.release) })
			cfg := startSFTPWith(t, sftp.Handlers{FileGet: mem.FileGet, FilePut: mem.FilePut, FileCmd: mem.FileCmd, FileList: h})
			cfg.Timeout = connconfig.Duration(300 * time.Millisecond) // its sshd goes on answering the keepalives
			dial, err := cfg.Dialer(testEnv)
			if err != nil {
				t.Fatal(err)
			}
			s, err := dial(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			done := make(chan error, 1)
			go func() { done <- ask(s) }()
			select {
			case err := <-done:
				if err == nil || retry.IsPermanent(classify(err)) {
					t.Errorf("got %v, want a failure that may pass", err)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("the request has no end")
			}
		})
	}
}

// A server that answers the SSH handshake, then nothing when the SFTP session opens, ends with the
// context of the dial.
func TestAnSFTPSessionThatNeverOpensEndsWithItsContext(t *testing.T) {
	cfg := startSSHWith(t, func(ch ssh.Channel) { _, _ = io.Copy(io.Discard, ch) })
	cfg.Timeout = connconfig.Duration(time.Minute)
	dial, err := cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := dial(ctx); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a session opened")
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the dial outlives its context")
	}
}

// slowReader gives nothing until its context, or the session, ends.
type slowReader struct{ done <-chan struct{} }

func (r slowReader) Read([]byte) (int, error) { <-r.done; return 0, errors.New("connection lost") }
func (r slowReader) Close() error             { return nil }

// slowServer never ends the download of one file.
type slowServer struct {
	*stubServer
	slow string
	ctx  context.Context
}

func (s *slowServer) Open(p string) (io.ReadCloser, error) {
	if path.Base(p) == s.slow {
		s.mu.Lock()
		s.opened = append(s.opened, s.slow)
		s.mu.Unlock()
		return slowReader{s.ctx.Done()}, nil
	}
	return s.stubServer.Open(p)
}

// A file that takes longer than a poll goes last in the next one, so that it holds no other back,
// and is set aside after its failures rather than started again for ever (#725).
func TestAFileLongerThanAPollHoldsNoOtherBack(t *testing.T) {
	stub := newStub("a-large.edi", "b.edi", "c.edi")
	var delivered []string
	p, set := quarantinePoller(stub, func(r Received) error { delivered = append(delivered, path.Base(r.RemotePath)); return nil })
	p.Dial = func(ctx context.Context) (Session, error) { return &slowServer{stub, "a-large.edi", ctx}, nil }
	p.PollTimeout = 500 * time.Millisecond // half of it is enough for the files before, on a busy machine
	for range 6 {
		_, _ = p.PollOnce(t.Context())
	}
	if strings.Join(delivered, " ") != "b.edi c.edi" {
		t.Errorf("delivered %v, want the two other files", delivered)
	}
	if len(*set) != 1 || (*set)[0] != "a-large.edi FAILED" {
		t.Errorf("set aside %v, want the file that never ends", *set)
	}
}

// goneServer loses a file, or its connection, while the intake refuses it.
func TestARefusedFileNeverEndsThePolling(t *testing.T) {
	for name, after := range map[string]func(s *stubServer){
		"the partner removed it":       func(s *stubServer) { s.gone = map[string]bool{"a.edi": true} },
		"the server stopped answering": func(s *stubServer) { s.statErr = errors.New("connection lost") },
	} {
		s := newStub("a.edi")
		p, _ := quarantinePoller(s, func(Received) error {
			s.mu.Lock()
			defer s.mu.Unlock()
			after(s)
			return retry.Permanent(errors.New("intake answered 413"))
		})
		if _, err := p.PollOnce(t.Context()); err == nil || retry.IsPermanent(err) {
			t.Errorf("%s: %v (permanent %v), want a failure that Run goes on after", name, err, retry.IsPermanent(err))
		}
	}
}

// brokenArchive cannot open its files for now.
type brokenArchive struct {
	archive.Archive
	err error
}

func (a brokenArchive) Get(context.Context, archive.Ref) (io.ReadCloser, error) { return nil, a.err }

// An archive that fails for now is a failure that passes, whatever it fails with; a file it does not
// have is not (#725).
func TestPushTriesAgainWhenTheArchiveFails(t *testing.T) {
	cfg, _ := startSFTP(t)
	dial, err := cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	ref := archive.Ref(strings.Repeat("ab", 32))
	for _, c := range []struct {
		err       error
		permanent bool
	}{
		{fmt.Errorf("%w: too many open files", archive.ErrUnavailable), false},
		{fmt.Errorf("%w: %w", archive.ErrUnavailable, fs.ErrNotExist), false}, // its volume is not mounted
		{fmt.Errorf("%w: %w", archive.ErrUnavailable, fs.ErrPermission), false},
		{archive.ErrNotFound, true},
	} {
		p := &Pusher{Dial: dial, Dir: "/", Archive: brokenArchive{err: c.err}, Retry: retry.Policy{MaxAttempts: 1, Initial: 1, Max: 1}}
		if _, err := p.Push(t.Context(), "po.edi", ref); err == nil || retry.IsPermanent(err) != c.permanent || errors.Is(err, archive.ErrUnavailable) == c.permanent {
			t.Errorf("%v: %v (permanent %v)", c.err, err, retry.IsPermanent(err))
		}
	}
}
