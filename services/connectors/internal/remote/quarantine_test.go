package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// stubServer is a remote folder in memory that counts the files opened.
type stubServer struct {
	mu       sync.Mutex
	files    map[string]string // path -> content
	opened   []string
	failOpen map[string]bool  // names whose Open fails: a file the server cannot read
	gone     map[string]bool  // names Stat no longer finds: removed meanwhile
	statErr  error            // what every Stat answers: a server that stopped answering
	statFor  map[string]error // what Stat answers for a name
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
	if s.statErr != nil {
		return Entry{}, s.statErr
	}
	if err := s.statFor[path.Base(p)]; err != nil {
		return Entry{}, err
	}
	c, ok := s.files[p]
	if !ok || s.gone[path.Base(p)] {
		return Entry{}, fs.ErrNotExist
	}
	return Entry{Name: path.Base(p), Size: int64(len(c)), ModTime: time.Unix(1, 0)}, nil
}

func (s *stubServer) Open(p string) (io.ReadCloser, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.opened = append(s.opened, path.Base(p))
	if s.failOpen[path.Base(p)] {
		return nil, errors.New("permission denied")
	}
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
	s.failOpen = map[string]bool{"bad.edi": true}
	p, set := quarantinePoller(s, func(Received) error { return nil })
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

// The intake or the archive unavailable is not the files' failure: the poll stops at the first
// file, and nothing is counted however long it lasts. Once they are back, every file is taken.
func TestPollCountsNothingWhileTheIntakeOrTheArchiveIsDown(t *testing.T) {
	for name, down := range map[string]func(*Poller){
		"intake": func(p *Poller) {
			p.Deliver = func(context.Context, Received) error { return retry.Later(errors.New("intake answered 503")) }
		},
		"archive": func(p *Poller) { p.Archive = &downArchive{} },
	} {
		s := newStub("a.edi", "b.edi")
		p, set := quarantinePoller(s, func(Received) error { return nil })
		deliver, store := p.Deliver, p.Archive
		down(p)
		for poll := 1; poll <= 6; poll++ {
			if _, err := p.PollOnce(t.Context()); err == nil {
				t.Fatalf("%s, poll %d: no error", name, poll)
			}
		}
		if len(s.opened) != 6 || len(*set) != 0 {
			t.Fatalf("%s: opened %v, set aside %v; want one download a poll, nothing set aside", name, s.opened, *set)
		}
		p.Deliver, p.Archive = deliver, store
		if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 2 {
			t.Fatalf("%s back: got %v, %v", name, got, err)
		}
	}
}

// downArchive is an archive that cannot store anything.
type downArchive struct{ archive.Memory }

func (*downArchive) Put(context.Context, io.Reader) (archive.Ref, int64, error) {
	return "", 0, fmt.Errorf("%w: disk full", archive.ErrUnavailable)
}

// A file gone between the listing and its download failed nothing; a server that stops
// answering stops the poll, and fails no file either.
func TestPollCountsNeitherAFileGoneNorAServerThatStopsAnswering(t *testing.T) {
	s := newStub("a.edi", "b.edi")
	s.failOpen = map[string]bool{"a.edi": true}
	s.gone = map[string]bool{"a.edi": true}
	p, set := quarantinePoller(s, func(Received) error { return nil })
	for range 5 {
		_, _ = p.PollOnce(t.Context())
		s.files["/in/b.edi"] = "UNB+UNOA:3+b.edi'" // sent again
	}
	if len(*set) != 0 || len(s.in("/quarantine")) != 0 {
		t.Fatalf("set aside %v: a file gone counted as failing", *set)
	}
	s.gone, s.statErr = nil, errors.New("connection lost")
	opened := len(s.opened)
	for range 5 {
		if _, err := p.PollOnce(t.Context()); err == nil || !strings.Contains(err.Error(), "no longer answers") {
			t.Fatalf("poll: %v; want the poll stopped", err)
		}
	}
	if len(*set) != 0 || len(s.opened) != opened+5 {
		t.Fatalf("set aside %v, opened %v: want one download a poll, nothing set aside", *set, s.opened[opened:])
	}
}

// A file the server refuses to show (permission denied) is the file's failure, counted; a file
// on which the server stops answering goes last at the next poll, so the others are taken.
func TestPollCountsAFileItMayNotReadAndTakesOthersBeforeOneThatBreaksTheSession(t *testing.T) {
	s := newStub("a.edi")
	s.failOpen = map[string]bool{"a.edi": true}
	s.statFor = map[string]error{"a.edi": fs.ErrPermission}
	p, set := quarantinePoller(s, func(Received) error { return nil })
	for range 3 {
		_, _ = p.PollOnce(t.Context())
	}
	if len(*set) != 1 {
		t.Fatalf("set aside %v; want the file the server may not read", *set)
	}

	s = newStub("a.edi", "b.edi")
	s.failOpen = map[string]bool{"a.edi": true}
	s.statFor = map[string]error{"a.edi": errors.New("connection lost")}
	p, _ = quarantinePoller(s, func(Received) error { return nil })
	if got, _ := p.PollOnce(t.Context()); len(got) != 0 {
		t.Fatalf("first poll took %v; want it stopped at a.edi", got)
	}
	if got, _ := p.PollOnce(t.Context()); len(got) != 1 || path.Base(got[0].RemotePath) != "b.edi" {
		t.Fatalf("second poll took %v; want b.edi, before a.edi", got)
	}
}

// Polled tells a poll that went through the whole listing, and whether a file of it failed, from one
// that stopped on the way: the first endpoint answers, the second does not (#650).
func TestPollSaysWhetherItWentThroughTheListing(t *testing.T) {
	refuse := errors.New("unreadable")
	for name, c := range map[string]struct {
		deliver func(Received) error
		statErr error
		want    string
	}{
		"every file taken":           {deliver: func(Received) error { return nil }, want: "clean"},
		"one file fails":             {deliver: func(r Received) error { return map[bool]error{true: refuse}[path.Base(r.RemotePath) == "b.edi"] }, want: "not clean"},
		"the intake asks to wait":    {deliver: func(Received) error { return retry.After(refuse, time.Hour) }, want: ""},
		"the server stops answering": {deliver: func(Received) error { return refuse }, statErr: errors.New("connection reset"), want: ""},
	} {
		t.Run(name, func(t *testing.T) {
			s := newStub("a.edi", "b.edi", "c.edi")
			p, _ := quarantinePoller(s, c.deliver)
			p.Archive = &statAfterPut{s: s, err: c.statErr}
			got := ""
			p.Polled = func(clean bool) { got += map[bool]string{true: "clean", false: "not clean"}[clean] }
			_, _ = p.PollOnce(t.Context())
			if got != c.want {
				t.Fatalf("told %q, want %q", got, c.want)
			}
		})
	}
	// A server that cannot be reached, and a lease held elsewhere: nothing is told.
	p, _ := quarantinePoller(newStub("a.edi"), func(Received) error { return nil })
	p.Polled = func(bool) { t.Error("told of a poll that read nothing") }
	p.Dial = func(context.Context) (Session, error) { return nil, errors.New("connection refused") }
	if _, err := p.PollOnce(t.Context()); err == nil {
		t.Fatal("no error")
	}
	if err := lease.Hold(t.Context(), p.Leases, "remote:"+p.Endpoint, "another", time.Minute, func(ctx context.Context, _ *lease.Held) error {
		_, err := p.PollOnce(ctx)
		return err
	}); !errors.Is(err, lease.ErrHeld) {
		t.Fatalf("held: %v", err)
	}
}

// statAfterPut is an archive after which, with err, the server answers nothing more.
type statAfterPut struct {
	archive.Memory
	s   *stubServer
	err error
}

func (a *statAfterPut) Put(ctx context.Context, r io.Reader) (archive.Ref, int64, error) {
	if a.err != nil {
		a.s.mu.Lock()
		a.s.statErr = a.err
		a.s.mu.Unlock()
	}
	return a.Memory.Put(ctx, r)
}

// Files the intake does not take for a reason it says is not theirs stop the poll, without being
// set aside (#648), but they do not hold the others back: each goes last at the next polls.
func TestPollTriesTheFilesItStoppedAtLast(t *testing.T) {
	s := newStub("a.edi", "b.edi", "c.edi", "d.edi")
	var delivered []string
	p, set := quarantinePoller(s, func(r Received) error {
		name := path.Base(r.RemotePath)
		if name == "a.edi" || name == "b.edi" {
			return retry.Later(errors.New("intake answered 422"))
		}
		delivered = append(delivered, name)
		return nil
	})
	for range 3 {
		if _, err := p.PollOnce(t.Context()); err == nil {
			t.Fatal("the files the intake does not take gave no error")
		}
	}
	if strings.Join(delivered, " ") != "c.edi d.edi" {
		t.Fatalf("delivered %v, want the two other files by the third poll", delivered)
	}
	if len(*set) != 0 || s.files["/in/a.edi"] == "" || s.files["/in/b.edi"] == "" {
		t.Fatalf("set aside %v, left %v", *set, s.files)
	}
}

// A file that meets a bug of the connectors is a file that fails: the others are taken, the process
// goes on, and the file is set aside like any other that keeps failing.
func TestPollTakesTheOtherFilesWhenOneMeetsABug(t *testing.T) {
	s := newStub("bad.edi", "good.edi")
	var taken []string
	p, set := quarantinePoller(s, func(r Received) error {
		if path.Base(r.RemotePath) == "bad.edi" {
			var none []string
			_ = none[len(r.RemotePath)]
		}
		taken = append(taken, path.Base(r.RemotePath))
		return nil
	})
	for poll := 1; poll <= 3; poll++ {
		_, err := p.PollOnce(t.Context())
		var bug *obs.PanicError
		if !errors.As(err, &bug) || retry.IsPermanent(err) {
			t.Fatalf("poll %d: %v, want the bug, and a poller that goes on", poll, err)
		}
	}
	if !slices.Equal(taken, []string{"good.edi"}) {
		t.Errorf("took %v, want the good file once", taken)
	}
	if !slices.Equal(*set, []string{"bad.edi FAILED"}) {
		t.Errorf("set aside %v, want the bad file once", *set)
	}
}

// A server whose answer leads to a bug fails its own poll: nothing else of the service stops.
func TestPollOutlivesABugInTheSession(t *testing.T) {
	p, _ := quarantinePoller(newStub("a.edi"), func(Received) error { return nil })
	p.Dial = func(context.Context) (Session, error) { panic("an answer nobody expected") }
	var bug *obs.PanicError
	if _, wait, err := p.pollOnce(t.Context(), time.Minute); !errors.As(err, &bug) || wait != time.Minute {
		t.Fatalf("%v, want the bug as an error; the next poll in %v, want a minute", err, wait)
	}
	// The other replicas leave the endpoint alone for as long.
	if _, err := p.PollOnce(t.Context()); !errors.Is(err, lease.ErrHeld) {
		t.Errorf("%v, want a poll that is not due", err)
	}
	p.Leases = &lease.Memory{}
	p.Dial = newStub("a.edi").dial
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 1 {
		t.Errorf("the next poll took %v, %v; want the file", got, err)
	}
}

// buggySession is a server whose answer to a removal leads to a bug.
type buggySession struct{ *stubServer }

func (buggySession) Remove(string) error         { panic("a bug") }
func (buggySession) Rename(string, string) error { panic("a bug") }

// A bug that comes once the file is delivered is no failure of the file: it is not set aside, and the
// intake knows it when it is offered again.
func TestPollDoesNotSetAsideADeliveredFile(t *testing.T) {
	s := newStub("a.edi")
	p, set := quarantinePoller(s, func(Received) error { return nil })
	p.Dial = func(context.Context) (Session, error) { return buggySession{s}, nil }
	for poll := 1; poll <= 5; poll++ {
		var bug *obs.PanicError
		if got, err := p.PollOnce(t.Context()); !errors.As(err, &bug) || len(got) != 1 {
			t.Fatalf("poll %d: %v, %v; want the file delivered, and the bug", poll, got, err)
		}
	}
	if len(*set) != 0 {
		t.Errorf("set aside %v", *set)
	}
}
