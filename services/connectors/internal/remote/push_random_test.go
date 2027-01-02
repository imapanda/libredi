package remote

import (
	"context"
	"fmt"
	"io"
	"math/rand/v2"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// unsteady is a server whose connections are lost at any request, before it is done or after, and whose
// idle sessions may be closed.
type unsteady struct {
	*fake
	t      *testing.T
	mu     sync.Mutex
	rand   *rand.Rand
	losses float64
	open   atomic.Int32
	most   int32
}

type unsteadySession struct {
	*unsteady
	lost, closed atomic.Bool
	busy         atomic.Int32
	last         atomic.Int64
}

func (u *unsteady) chance(p float64) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.rand.Float64() < p
}

func (u *unsteady) dial(context.Context) (Session, error) {
	if u.chance(u.losses) {
		return nil, errClosed
	}
	if n := u.open.Add(1); n > u.most {
		u.t.Errorf("%d sessions at once, want %d at most", n, u.most)
	}
	s := &unsteadySession{unsteady: u}
	s.last.Store(time.Now().UnixNano())
	return s, nil
}

func (s *unsteadySession) Close() error {
	if s.closed.CompareAndSwap(false, true) {
		s.open.Add(-1)
	}
	return nil
}

// do runs one request, whose connection may be lost before it or after it.
func (s *unsteadySession) do(request func() error) error {
	if s.busy.Add(1) > 1 {
		s.t.Error("two requests at once on a session")
	}
	defer s.busy.Add(-1)
	idle := time.Since(time.Unix(0, s.last.Load()))
	time.Sleep(5 * time.Millisecond)
	s.last.Store(time.Now().UnixNano())
	if s.closed.Load() || s.lost.Load() || idle > time.Second && s.chance(0.5) || s.chance(s.losses) {
		s.lost.Store(true)
		return errClosed
	}
	err := request()
	if s.chance(s.losses) {
		s.lost.Store(true)
		return errClosed
	}
	return err
}

func (s *unsteadySession) Stat(p string) (e Entry, err error) {
	err = s.do(func() (err error) { e, err = s.fake.Stat(p); return err })
	return e, err
}

func (s *unsteadySession) Open(p string) (r io.ReadCloser, err error) {
	err = s.do(func() (err error) { r, err = s.fake.Open(p); return err })
	return r, err
}

func (s *unsteadySession) Create(p string) (w io.WriteCloser, err error) {
	if err = s.do(func() (err error) { w, err = s.fake.Create(p); return err }); err != nil {
		if w != nil {
			_ = w.Close() // it is there, empty
		}
		return nil, err
	}
	return unsteadyWriter{w, s}, nil
}

func (s *unsteadySession) Rename(from, to string) error {
	return s.do(func() error { return s.fake.Rename(from, to) })
}

func (s *unsteadySession) Remove(p string) error {
	return s.do(func() error { return s.fake.Remove(p) })
}

type unsteadyWriter struct {
	io.WriteCloser
	s *unsteadySession
}

func (w unsteadyWriter) Write(b []byte) (n int, err error) {
	err = w.s.do(func() (err error) { n, err = w.WriteCloser.Write(b); return err })
	return n, err
}

func (w unsteadyWriter) Close() error {
	return w.s.do(w.WriteCloser.Close)
}

// Whatever the moment a connection is lost at, each file arrives whole, under its name, in the end;
// nothing else stays at the partner's; and a session serves one delivery at a time.
func TestDeliveriesOnAnUnsteadyServer(t *testing.T) {
	for seed := range uint64(200) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const workers, files = 2, 15
				server := &unsteady{fake: newFake(nil), t: t, rand: rand.New(rand.NewPCG(seed, 1)), losses: float64(seed%5) * 0.05, most: workers}
				a := &archive.Memory{}
				p := &Pusher{Dial: server.dial, Dir: "/out", Archive: a, KeepOpen: 2 * time.Second,
					Retry: retry.Policy{MaxAttempts: 2, Initial: 100 * time.Millisecond, Max: time.Second}}
				var wg sync.WaitGroup
				for w := range workers {
					wg.Go(func() {
						for i := range files {
							content := fmt.Sprintf("UNB+%d+%d'", w, i)
							ref, _, err := a.Put(t.Context(), strings.NewReader(content))
							if err != nil {
								t.Error(err)
								return
							}
							name := fmt.Sprintf("po-%d-%02d.edi", w, i)
							for tries := 0; ; tries++ {
								if _, err = p.Push(t.Context(), name, ref); err == nil {
									break
								}
								if retry.IsPermanent(err) || tries == 200 {
									t.Errorf("%s: %v", name, err)
									return
								}
							}
							if server.chance(0.3) {
								time.Sleep(time.Duration(i%4) * time.Second) // no file to send for a while
							}
						}
					})
				}
				wg.Wait()
				server.losses = 0
				ref, _, _ := a.Put(t.Context(), strings.NewReader("last"))
				for range 3 { // the next deliveries tidy up what the last failures left
					if _, err := p.Push(t.Context(), "last.edi", ref); err != nil {
						t.Fatal(err)
					}
				}
				time.Sleep(3 * time.Second)
				entries, _ := server.List("/out")
				for _, e := range entries {
					if strings.HasPrefix(e.Name, ".") {
						t.Errorf("%s is left at the partner's", e.Name)
					}
				}
				for w := range workers {
					for i := range files {
						if got, want := server.files[path.Join("/out", fmt.Sprintf("po-%d-%02d.edi", w, i))], fmt.Sprintf("UNB+%d+%d'", w, i); got != want {
							t.Errorf("file %d of %d: %q, want %q", i, w, got, want)
						}
					}
				}
				if n := server.open.Load(); n != 0 {
					t.Errorf("%d sessions still open", n)
				}
			})
		})
	}
}
