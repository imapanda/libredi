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
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// sessions is a server that counts its sessions. Each one fails every request once it is closed.
type sessions struct {
	*fake
	mu     sync.Mutex
	opened []*countedSession
}

type countedSession struct {
	*fake
	closed  atomic.Bool
	refuses error // what it answers from now on
}

var oneTry = retry.Policy{MaxAttempts: 1, Initial: 1, Max: 1}

var errClosed = errors.New("connection reset by peer")

func (c *countedSession) Close() error { c.closed.Store(true); return nil }

func (c *countedSession) Stat(p string) (Entry, error) {
	if c.closed.Load() {
		return Entry{}, errClosed
	}
	if c.refuses != nil {
		return Entry{}, c.refuses
	}
	return c.fake.Stat(p)
}

func (c *countedSession) Create(p string) (io.WriteCloser, error) {
	if c.closed.Load() {
		return nil, errClosed
	}
	return c.fake.Create(p)
}

func (s *sessions) dial(context.Context) (Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := &countedSession{fake: s.fake}
	s.opened = append(s.opened, c)
	return c, nil
}

func (s *sessions) open() (n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.opened {
		if !c.closed.Load() {
			n++
		}
	}
	return n
}

func sessionsPusher(t *testing.T) (*Pusher, *sessions, archive.Ref) {
	t.Helper()
	a := &archive.Memory{}
	ref, _, err := a.Put(t.Context(), strings.NewReader("UNB+1'"))
	if err != nil {
		t.Fatal(err)
	}
	server := &sessions{fake: newFake(nil)}
	return &Pusher{Dial: server.dial, Dir: "/out", Archive: a, Retry: oneTry, KeepOpen: 2 * time.Second}, server, ref
}

// A backlog of deliveries logs in once for a hundred files, not once for each; the session is closed a
// moment after the last one.
func TestDeliveriesShareASession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, server, ref := sessionsPusher(t)
		push := func(name string) {
			t.Helper()
			ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
			defer cancel() // each delivery ends its context: the session goes on
			if _, err := p.Push(ctx, name, ref); err != nil {
				t.Fatal(err)
			}
		}
		for i := range 250 {
			push(fmt.Sprintf("po-%d.edi", i))
			time.Sleep(time.Second)
		}
		if n := len(server.opened); n != 3 {
			t.Errorf("%d sessions for 250 deliveries, want 3", n)
		}
		if n := server.open(); n != 1 {
			t.Errorf("%d sessions open while deliveries follow each other, want 1", n)
		}
		time.Sleep(3 * time.Second)
		if n := server.open(); n != 0 || len(p.idle) != 0 {
			t.Errorf("%d sessions open, %d idle, once there are no more deliveries", n, len(p.idle))
		}
		push("later.edi")
		if n := len(server.opened); n != 4 {
			t.Errorf("%d sessions, want another one", n)
		}
		time.Sleep(3 * time.Second)
	})
}

// A session that the server closed while it was idle costs the next delivery nothing.
func TestASessionClosedByTheServerIsNotAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, server, ref := sessionsPusher(t)
		for i := range 3 {
			d, err := p.Push(t.Context(), fmt.Sprintf("po-%d.edi", i), ref)
			if err != nil || d.Attempts != 1 {
				t.Fatalf("delivery %d: %v after %d attempts", i, err, d.Attempts)
			}
			for _, s := range server.opened {
				s.closed.Store(true) // its idle timeout
			}
		}
		if n := len(server.opened); n != 3 {
			t.Errorf("%d sessions, want one for each", n)
		}
		time.Sleep(3 * time.Second)
	})
}

// Servers say in several ways that they no longer serve an idle session. None is the failure of the
// delivery that finds it so, and a refused login least of all, which would not be tried again.
func TestAnIdleSessionThatIsNoLongerServedIsReplaced(t *testing.T) {
	for name, answer := range map[string]error{
		"a connection closed": io.EOF,
		"421":                 &textproto.Error{Code: 421, Msg: "Timeout"},
		"530, logged out":     &textproto.Error{Code: 530, Msg: "Please login with USER and PASS"},
		"no permission":       fs.ErrPermission,
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				p, server, ref := sessionsPusher(t)
				for i := range 3 {
					d, err := p.Push(t.Context(), fmt.Sprintf("po-%d.edi", i), ref)
					if err != nil || d.Attempts != 1 {
						t.Fatalf("delivery %d: %v after %d attempts", i, err, d.Attempts)
					}
					server.opened[i].refuses = answer
				}
				if n := len(server.opened); n != 3 || server.open() != 1 {
					t.Errorf("%d sessions, %d open; want one for each, and the last one open", n, server.open())
				}
				p.Close()
				if server.open() != 0 {
					t.Errorf("%d sessions open once closed", server.open())
				}
			})
		})
	}
}

// Deliveries at once have a session each, and one that fails leaves none to the next.
func TestASessionServesOneDeliveryAtATime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, server, ref := sessionsPusher(t)
		server.onStat = func(*fake, string) { time.Sleep(10 * time.Millisecond) }
		var wg sync.WaitGroup
		for i := range 2 {
			wg.Go(func() {
				for j := range 20 {
					if _, err := p.Push(t.Context(), fmt.Sprintf("po-%d-%d.edi", i, j), ref); err != nil {
						t.Error(err)
					}
				}
			})
		}
		wg.Wait()
		if n := len(server.opened); n != 2 {
			t.Errorf("%d sessions for two deliveries at once, want 2", n)
		}
		p.Archive = brokenArchive{err: fmt.Errorf("%w: disk", archive.ErrUnavailable)}
		for i := range 2 {
			if _, err := p.Push(t.Context(), fmt.Sprintf("fails-%d.edi", i), ref); err == nil {
				t.Fatal("delivered without its file")
			}
		}
		if n := server.open(); n != 0 {
			t.Errorf("%d sessions left by deliveries that failed", n)
		}
	})
}

// A bug of ours in the middle of an upload leaves its session to nobody.
func TestAPanicLeavesNoSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, server, ref := sessionsPusher(t)
		p.Archive = nil // a nil pointer
		func() {
			defer func() { _ = recover() }()
			_, _ = p.Push(t.Context(), "po.edi", ref)
			t.Error("no panic")
		}()
		if server.open() != 0 || len(server.opened) != 1 || len(p.idle) != 0 {
			t.Errorf("%d sessions open of %d, %d idle", server.open(), len(server.opened), len(p.idle))
		}
	})
}

// The time limit of a delivery closes its session, a shared one too.
func TestADeliveryOutOfTimeClosesTheSharedSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, server, ref := sessionsPusher(t)
		if _, err := p.Push(t.Context(), "first.edi", ref); err != nil {
			t.Fatal(err)
		}
		server.onStat = func(*fake, string) { time.Sleep(time.Hour) }
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		start := time.Now()
		_, err := p.Push(ctx, "hangs.edi", ref)
		if err == nil || server.open() != 0 || len(server.opened) != 1 {
			t.Errorf("after %v: %v, %d sessions open of %d", time.Since(start), err, server.open(), len(server.opened))
		}
	})
}

// Nor does it wait for a connection that the session is opening, as the one for the data of an FTP server
// whose passive ports are filtered: that connection has the context of the session.
func TestADeliveryOutOfTimeEndsTheConnectionsOfItsSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, server, ref := sessionsPusher(t)
		p.Dial = func(life context.Context) (Session, error) {
			server.onStat = func(*fake, string) {
				select {
				case <-life.Done():
				case <-time.After(time.Hour):
				}
			}
			return server.dial(life)
		}
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		start := time.Now()
		if _, err := p.Push(ctx, "po.edi", ref); err == nil {
			t.Error("delivered through a connection that never opened")
		}
		if took := time.Since(start); took != time.Minute {
			t.Errorf("a delivery of a minute ended after %v", took)
		}
	})
}

// The same with real servers, whose data connections open after the delivery that logged in has ended.
func TestDeliveriesShareASessionOfARealServer(t *testing.T) {
	sftpConfig, _ := startSFTP(t)
	ftpsConfig, _ := startFTPS(t)
	for name, cfg := range map[string]interface {
		Dialer(getenv func(string) string) (Dialer, error)
	}{"sftp": sftpConfig, "ftps": ftpsConfig} {
		t.Run(name, func(t *testing.T) {
			dial, err := cfg.Dialer(testEnv)
			if err != nil {
				t.Fatal(err)
			}
			var dials atomic.Int32
			a := &archive.Memory{}
			p := &Pusher{Dir: "/", Archive: a, Retry: oneTry, KeepOpen: 30 * time.Second, Dial: func(ctx context.Context) (Session, error) {
				dials.Add(1)
				return dial(ctx)
			}}
			defer p.Close()
			for i := range 10 {
				ref, _, err := a.Put(t.Context(), strings.NewReader(fmt.Sprintf("UNB+%d'", i)))
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(t.Context())
				d, err := p.Push(ctx, fmt.Sprintf("shared-%d.edi", i), ref)
				cancel()
				if err != nil || d.AlreadyPresent {
					t.Fatalf("delivery %d: %+v, %v", i, d, err)
				}
			}
			if n := dials.Load(); n != 1 {
				t.Errorf("%d logins for 10 deliveries, want 1", n)
			}
		})
	}
}

// An answer that comes after the time limit is not taken for that of the next request: the connection
// is closed once one is late.
func TestALateAnswerClosesTheConnection(t *testing.T) {
	here, there := net.Pipe()
	defer there.Close()
	c := &idleConn{Conn: replies.Limit(here, replies.Unlimited), idle: 20 * time.Millisecond}
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("got %v, want the time limit", err)
	}
	if _, err := c.Write([]byte("NOOP\r\n")); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Errorf("the next request: %v, want a closed connection", err)
	}
}
