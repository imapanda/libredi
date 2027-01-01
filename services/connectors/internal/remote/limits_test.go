package remote

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
)

// lyingServer lists files of a size, and serves an endless stream for each, or serve bytes
// when it is set.
type lyingServer struct {
	entries []Entry
	read    int64
	serve   int64
}

func (l *lyingServer) dial(context.Context) (Session, error) { return l, nil }
func (l *lyingServer) List(string) ([]Entry, error)          { return l.entries, nil }
func (l *lyingServer) Stat(p string) (Entry, error) {
	for _, e := range l.entries {
		if "/"+e.Name == p {
			return e, nil
		}
	}
	return Entry{}, fs.ErrNotExist
}
func (l *lyingServer) Open(string) (io.ReadCloser, error) {
	if l.serve > 0 {
		return io.NopCloser(io.LimitReader(l, l.serve)), nil
	}
	return io.NopCloser(l), nil
}
func (l *lyingServer) Read(p []byte) (int, error) {
	clear(p)
	l.read += int64(len(p))
	return len(p), nil
}
func (l *lyingServer) Create(string) (io.WriteCloser, error) { return nil, errors.New("read only") }
func (l *lyingServer) Rename(string, string) error           { return errors.New("read only") }
func (l *lyingServer) Remove(string) error                   { return errors.New("read only") }
func (l *lyingServer) Close() error                          { return nil }

// A server that lists a small file and sends an endless stream is cut at the size it listed:
// nothing is stored, nothing is delivered, and the archive keeps no part of it.
func TestPollStopsADownloadAtTheSizeListed(t *testing.T) {
	server := &lyingServer{entries: []Entry{{Name: "small.edi", Size: 100, ModTime: time.Unix(1, 0)}}}
	root := t.TempDir()
	p := &Poller{Endpoint: "partner-1", Dial: server.dial, Dir: "/", TakeUnstable: true,
		Archive: &archive.Filesystem{Root: root}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error {
			t.Error("a file larger than listed was delivered")
			return nil
		}}
	got, err := p.PollOnce(t.Context())
	if len(got) != 0 || !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("got %v, %v; want the download cut as too large", got, err)
	}
	if server.read > 100+64<<10 {
		t.Fatalf("read %d bytes of a file listed at 100", server.read)
	}
	for _, pattern := range []string{"objects/*/*/*", "tmp/*"} {
		if left, _ := filepath.Glob(filepath.Join(root, pattern)); len(left) != 0 {
			t.Fatalf("left in the archive: %v", left)
		}
	}
}

// A file over MaxSize is not downloaded, and is reported once, not at every poll; it is
// reported again once it changes.
func TestPollReportsAFileOverTheMaximumOnce(t *testing.T) {
	server := &lyingServer{entries: []Entry{{Name: "big.edi", Size: 2 << 20, ModTime: time.Unix(1, 0)}}}
	var reported []string
	p := &Poller{Endpoint: "partner-1", Dial: server.dial, Dir: "/", TakeUnstable: true, MaxSize: 1 << 20,
		Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		TooLarge: func(remotePath string, size int64) { reported = append(reported, remotePath) },
		Deliver:  func(context.Context, Received) error { return nil }}
	if _, err := p.PollOnce(t.Context()); err == nil || !strings.Contains(err.Error(), "over the 1048576 limit") {
		t.Fatalf("first poll: %v; want the file reported", err)
	}
	for range 3 {
		if _, err := p.PollOnce(t.Context()); err != nil {
			t.Fatalf("a later poll reported the file again: %v", err)
		}
	}
	server.entries[0].ModTime = time.Unix(2, 0) // it changed
	if _, err := p.PollOnce(t.Context()); err == nil {
		t.Fatal("a file that changed, still too large, was not reported again")
	}
	if len(reported) != 2 || server.read != 0 {
		t.Fatalf("reported %v, read %d bytes; want two reports and no download", reported, server.read)
	}
}

// The archive a source endpoint writes through takes nothing over the endpoint's maximum.
func TestLimitedArchiveRefusesAFileOverItsMaximum(t *testing.T) {
	a := archive.Limit(&archive.Memory{}, 10)
	if _, _, err := a.Put(t.Context(), strings.NewReader(strings.Repeat("x", 11))); !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("11 bytes through a limit of 10: %v", err)
	}
	if _, n, err := a.Put(t.Context(), strings.NewReader(strings.Repeat("x", 10))); err != nil || n != 10 {
		t.Fatalf("10 bytes through a limit of 10: %d, %v", n, err)
	}
}

// A download shorter than listed (a transfer cut, a file truncated meanwhile) stores nothing:
// the archive links no object, and the file is tried again at the next poll.
func TestPollStoresNothingOfAShortDownload(t *testing.T) {
	server := &lyingServer{entries: []Entry{{Name: "cut.edi", Size: 100, ModTime: time.Unix(1, 0)}}, serve: 60}
	root := t.TempDir()
	p := &Poller{Endpoint: "partner-1", Dial: server.dial, Dir: "/", TakeUnstable: true,
		Archive: &archive.Filesystem{Root: root}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error {
			t.Error("a file shorter than listed was delivered")
			return nil
		}}
	for poll := range 2 {
		got, err := p.PollOnce(t.Context())
		if len(got) != 0 || !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("poll %d: got %v, %v; want the download refused as short", poll, got, err)
		}
	}
	for _, pattern := range []string{"objects/*/*/*", "tmp/*"} {
		if left, _ := filepath.Glob(filepath.Join(root, pattern)); len(left) != 0 {
			t.Fatalf("left in the archive: %v", left)
		}
	}
}

// A file the server sends more of than it lists is downloaded and reported once, not at
// every poll; once it changes, it is tried again.
func TestPollReportsAFileLongerThanListedOnce(t *testing.T) {
	server := &lyingServer{entries: []Entry{{Name: "longer.edi", Size: 100, ModTime: time.Unix(1, 0)}}}
	p := &Poller{Endpoint: "partner-1", Dial: server.dial, Dir: "/", TakeUnstable: true,
		Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error { return nil }}
	if _, err := p.PollOnce(t.Context()); !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("first poll: %v; want the file reported", err)
	}
	read := server.read
	for range 3 {
		if _, err := p.PollOnce(t.Context()); err != nil {
			t.Fatalf("a later poll reported the file again: %v", err)
		}
	}
	if server.read != read {
		t.Fatalf("the file was downloaded again: %d bytes read, %d after the first poll", server.read, read)
	}
	server.entries[0].ModTime = time.Unix(2, 0) // it changed
	if _, err := p.PollOnce(t.Context()); !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("a file that changed was not tried again: %v", err)
	}
}
