package remote

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// pushTo is a partner's server whose answers to a push go wrong half-way (#610). Like most FTP
// servers, and unlike OpenSSH, its rename replaces the file that has the name.
type pushTo struct {
	*fake
	// uploadEnds is what the server says at the end of an upload, whose bytes it kept.
	uploadEnds error
	// onOpen runs before a file is read back.
	onOpen func(p string)
	// hangs makes an upload wait until its session is closed.
	hangs  bool
	closed chan struct{}
	once   sync.Once
}

func (s *pushTo) dial(context.Context) (Session, error) { return s, nil }

func (s *pushTo) Open(p string) (io.ReadCloser, error) {
	if s.onOpen != nil {
		s.onOpen(p)
	}
	return s.fake.Open(p)
}

func (s *pushTo) Create(p string) (io.WriteCloser, error) {
	w, err := s.fake.Create(p)
	return &uploadTo{w, s}, err
}

func (s *pushTo) Close() error {
	if s.hangs {
		s.once.Do(func() { close(s.closed) })
	}
	return nil
}

type uploadTo struct {
	io.WriteCloser
	s *pushTo
}

func (u *uploadTo) Write(b []byte) (int, error) {
	if u.s.hangs {
		<-u.s.closed
		return 0, net.ErrClosed
	}
	return u.WriteCloser.Write(b)
}

func (u *uploadTo) Close() error { return errors.Join(u.WriteCloser.Close(), u.s.uploadEnds) }

// cutArchive gives the first bytes of a file, then fails, as a disk or a network share does.
type cutArchive struct{ archive.Archive }

func (a cutArchive) Get(ctx context.Context, ref archive.Ref) (io.ReadCloser, error) {
	r, err := a.Archive.Get(ctx, ref)
	if err != nil {
		return nil, err
	}
	return struct {
		io.Reader
		io.Closer
	}{io.MultiReader(io.LimitReader(r, 5), iotest.ErrReader(errors.New("input/output error"))), r}, nil
}

func (s *pushTo) content(p string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.files[p]
}

// Nothing of an upload that did not go well is left for the partner to take: neither the file
// under its name, nor the temporary one.
func TestPushPublishesNothingOfAnUploadThatDidNotGoWell(t *testing.T) {
	memory := &archive.Memory{}
	ref := put(t, memory, "UNH+1+ORDERS'")
	for name, c := range map[string]struct {
		server *pushTo
		from   archive.Archive
	}{
		"the server does not confirm the end": {&pushTo{fake: newFake(nil), uploadEnds: errors.New("426 transfer aborted")}, memory},
		"the archive fails half-way":          {&pushTo{fake: newFake(nil)}, cutArchive{memory}},
	} {
		t.Run(name, func(t *testing.T) {
			p := &Pusher{Dial: c.server.dial, Dir: "/in", Archive: c.from, Retry: fastRetry}
			if d, err := p.Push(t.Context(), "orders.edi", ref); err == nil || d.Attempts != fastRetry.MaxAttempts {
				t.Fatalf("got %+v, %v; want a failure after %d attempts", d, err, fastRetry.MaxAttempts)
			}
			if len(c.server.files) != 0 {
				t.Fatalf("the server holds %q, want nothing", c.server.files)
			}
		})
	}
}

// A file that has another size once in place was written by someone else meanwhile: a person must
// look, and the file is not sent again over theirs.
func TestPushSaysOnceThatTheFileInPlaceIsNotItsOwn(t *testing.T) {
	s := &pushTo{fake: newFake(nil)}
	s.onStat = func(f *fake, p string) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if _, ok := f.files[p]; ok {
			f.files[p] = "theirs"
		}
	}
	a := &archive.Memory{}
	p := &Pusher{Dial: s.dial, Dir: "/in", Archive: a, Retry: fastRetry}
	d, err := p.Push(t.Context(), "orders.edi", put(t, a, "UNH+1+ORDERS'"))
	if err == nil || d.Attempts != 1 || !strings.Contains(err.Error(), "remote size 6, sent 13") {
		t.Fatalf("got %+v, %v; want one attempt and both sizes", d, err)
	}
}

// A partner that takes the file while a second push compares it gets the second push.
func TestPushSendsAFileTakenWhileItWasCompared(t *testing.T) {
	s := &pushTo{fake: newFake(map[string]string{"/in/orders.edi": "UNH+1+ORDERS'"})}
	s.onOpen = func(p string) { _ = s.Remove(p) }
	a := &archive.Memory{}
	p := &Pusher{Dial: s.dial, Dir: "/in", Archive: a, Retry: fastRetry}
	d, err := p.Push(t.Context(), "orders.edi", put(t, a, "UNH+1+ORDERS'"))
	if err != nil || d.AlreadyPresent || s.content("/in/orders.edi") != "UNH+1+ORDERS'" {
		t.Fatalf("got %+v, %v, with %q in place", d, err, s.content("/in/orders.edi"))
	}
}

// A file under the name that cannot be read back may be the partner's: it is not replaced.
func TestPushDoesNotReplaceAFileItCannotRead(t *testing.T) {
	s := &pushTo{fake: newFake(map[string]string{"/in/orders.edi": "theirs"})}
	s.cut = 2
	a := &archive.Memory{}
	p := &Pusher{Dial: s.dial, Dir: "/in", Archive: a, Retry: fastRetry}
	if _, err := p.Push(t.Context(), "orders.edi", put(t, a, "ours")); err == nil {
		t.Fatal("delivered over a file it could not read")
	}
	if got := s.content("/in/orders.edi"); got != "theirs" {
		t.Fatalf("the partner's file now holds %q", got)
	}
}

// A file the archive does not have will not be there at the next attempt.
func TestPushGivesUpAFileTheArchiveDoesNotHave(t *testing.T) {
	s := &pushTo{fake: newFake(nil)}
	p := &Pusher{Dial: s.dial, Dir: "/in", Archive: &archive.Memory{}, Retry: fastRetry}
	d, err := p.Push(t.Context(), "orders.edi", archive.Ref(strings.Repeat("0", 64)))
	if !errors.Is(err, archive.ErrNotFound) || d.Attempts != 1 {
		t.Fatalf("got %+v, %v; want ErrNotFound after one attempt", d, err)
	}
}

// An upload that makes no progress ends with its attempt, whatever the server's connection does.
func TestPushBoundsAnAttempt(t *testing.T) {
	s := &pushTo{fake: newFake(nil), hangs: true, closed: make(chan struct{})}
	a := &archive.Memory{}
	p := &Pusher{Dial: s.dial, Dir: "/in", Archive: a, Retry: fastRetry, AttemptTimeout: 50 * time.Millisecond}
	ref, done := put(t, a, "UNH+1+ORDERS'"), make(chan error, 1)
	go func() {
		_, err := p.Push(t.Context(), "orders.edi", ref)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("got %v, want the failure of the upload", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the push still waits for the server")
	}
}
