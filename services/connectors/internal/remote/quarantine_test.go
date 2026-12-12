package remote

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// stubServer is a remote folder in memory that counts the files opened.
type stubServer struct {
	mu     sync.Mutex
	files  map[string]string // path -> content
	opened []string
}

func newStub(files ...string) *stubServer {
	s := &stubServer{files: map[string]string{}}
	for _, f := range files {
		s.files["/in/"+f] = "UNB+UNOA:3+" + f + "'"
	}
	return s
}

func (s *stubServer) dial(context.Context) (Session, error) { return s, nil }

func (s *stubServer) List(dir string) ([]Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Entry
	for p, c := range s.files {
		if path.Dir(p) == dir {
			out = append(out, Entry{Name: path.Base(p), Size: int64(len(c)), ModTime: time.Unix(1, 0)})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (s *stubServer) Stat(p string) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.files[p]
	if !ok {
		return Entry{}, fs.ErrNotExist
	}
	return Entry{Name: path.Base(p), Size: int64(len(c)), ModTime: time.Unix(1, 0)}, nil
}

func (s *stubServer) Open(p string) (io.ReadCloser, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.opened = append(s.opened, path.Base(p))
	return io.NopCloser(strings.NewReader(s.files[p])), nil
}

func (s *stubServer) Rename(from, to string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.files[from]
	if !ok {
		return fs.ErrNotExist
	}
	delete(s.files, from)
	s.files[to] = c
	return nil
}

func (s *stubServer) Remove(p string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.files, p)
	return nil
}

func (s *stubServer) Create(string) (io.WriteCloser, error) { return nil, errors.New("read only") }
func (s *stubServer) Close() error                          { return nil }

func (s *stubServer) in(dir string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for p := range s.files {
		if path.Dir(p) == dir {
			out = append(out, path.Base(p))
		}
	}
	sort.Strings(out)
	return out
}

func quarantinePoller(s *stubServer, deliver func(Received) error) (*Poller, *[]string) {
	var set []string
	return &Poller{Endpoint: "test/partner-sftp", Dial: s.dial, Dir: "/in", TakeUnstable: true,
		Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1", QuarantineDir: "/quarantine",
		Quarantine: &quarantine.Policy{Store: &quarantine.Memory{}, MaxFailures: 3,
			Quarantined: func(k quarantine.Key, code, where string) { set = append(set, k.Name+" "+code) }},
		Deliver: func(_ context.Context, r Received) error { return deliver(r) }}, &set
}

// #275: a file that fails every poll is set aside after MaxFailures, moved to the quarantine
// folder, reported once, and never downloaded again; the others are taken meanwhile.
func TestPollSetsAsideAFileThatKeepsFailing(t *testing.T) {
	s := newStub("bad.edi", "good.edi")
	p, set := quarantinePoller(s, func(r Received) error {
		if path.Base(r.RemotePath) == "bad.edi" {
			return errors.New("intake answered 503")
		}
		return nil
	})
	for poll := 1; poll <= 3; poll++ {
		if _, err := p.PollOnce(t.Context()); err == nil || retry.IsPermanent(err) {
			t.Fatalf("poll %d: %v; want the file's failure, which does not stop the poller", poll, err)
		}
	}
	if got := s.in("/in"); len(got) != 0 {
		t.Fatalf("left in /in: %v", got)
	}
	if moved := s.in("/quarantine"); len(moved) != 1 || !strings.HasSuffix(moved[0], "-bad.edi") {
		t.Fatalf("in /quarantine: %v", moved)
	}
	if len(*set) != 1 || (*set)[0] != "bad.edi FAILED" {
		t.Fatalf("reported %v, want bad.edi once", *set)
	}
	opened := len(s.opened)
	if _, err := p.PollOnce(t.Context()); err != nil || len(s.opened) != opened {
		t.Fatalf("a later poll: %v, opened %v", err, s.opened[opened:])
	}
}

// A file the intake refuses for good (413) is set aside at once, and the poller goes on: before,
// the refusal was permanent and stopped the endpoint's polling.
func TestPollSetsAsideAFileRefusedForGoodAtOnce(t *testing.T) {
	s := newStub("big.edi", "ok.edi")
	p, set := quarantinePoller(s, func(r Received) error {
		if path.Base(r.RemotePath) == "big.edi" {
			return retry.Permanent(errors.New("intake answered 413"))
		}
		return nil
	})
	got, err := p.PollOnce(t.Context())
	if len(got) != 1 || err == nil || retry.IsPermanent(err) {
		t.Fatalf("got %v, %v; want ok.edi taken and big.edi set aside, the poller going on", got, err)
	}
	if len(*set) != 1 || (*set)[0] != "big.edi REFUSED" {
		t.Fatalf("reported %v", *set)
	}
	if moved := s.in("/quarantine"); len(moved) != 1 {
		t.Fatalf("in /quarantine: %v", moved)
	}
}

// When the intake asks to wait (429, a partner's quota), the poll stops at that file: the
// others are not downloaded, and the wait goes to Run.
func TestPollStopsWhenTheIntakeAsksToWait(t *testing.T) {
	s := newStub("a.edi", "b.edi", "c.edi")
	p, set := quarantinePoller(s, func(Received) error {
		return retry.After(errors.New("intake answered 429"), time.Hour)
	})
	_, err := p.PollOnce(t.Context())
	if wait, ok := retry.AfterOf(err); !ok || wait != time.Hour {
		t.Fatalf("poll: %v; want the wait the intake asked for", err)
	}
	if len(s.opened) != 1 || len(*set) != 0 {
		t.Fatalf("opened %v, set aside %v; want one download, nothing set aside", s.opened, *set)
	}
	if retry.Wait(err, time.Minute) != time.Hour {
		t.Fatal("Run would poll again before the hour the intake asked for")
	}
}
