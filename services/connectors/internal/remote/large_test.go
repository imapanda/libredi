package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spf13/afero"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// A folder of 10,000 files is taken over several polls of DefaultMaxFiles each: every poll
// is short, the next one goes on where it stopped, and the stability check holds for the files
// a poll did not get to.
func TestPollTakesALargeFolderInBoundedPolls(t *testing.T) {
	files := map[string]string{}
	for i := range 10000 {
		files[fmt.Sprintf("/out/po-%05d.edi", i)] = fmt.Sprintf("UNB+UNOA:3+%05d'", i)
	}
	f := newFake(files)
	var delivered []Received
	p := fakePoller(f, &delivered)
	p.TakeUnstable = false
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("first poll: %d, %v; want every file seen once, none taken", len(got), err)
	}
	for poll := 2; len(delivered) < 10000; poll++ {
		if poll > 25 {
			t.Fatalf("%d files taken after %d polls", len(delivered), poll-1)
		}
		start := time.Now()
		got, err := p.PollOnce(t.Context())
		if err != nil || len(got) != DefaultMaxFiles {
			t.Fatalf("poll %d: %d files, %v; want %d", poll, len(got), err, DefaultMaxFiles)
		}
		if elapsed := time.Since(start); elapsed > 5*time.Second {
			t.Fatalf("poll %d took %v", poll, elapsed)
		}
	}
	if len(p.seen) != 0 {
		t.Fatalf("%d files still remembered after all were taken", len(p.seen))
	}
}

// countingFs counts the directory reads of an FTP server.
type countingFs struct {
	afero.Fs
	reads atomic.Int32
}

func (c *countingFs) Open(name string) (afero.File, error) {
	f, err := c.Fs.Open(name)
	if err != nil {
		return f, err
	}
	return &countingFile{File: f, fs: c}, nil
}

func (c *countingFs) OpenFile(name string, flag int, perm os.FileMode) (afero.File, error) {
	f, err := c.Fs.OpenFile(name, flag, perm)
	if err != nil {
		return f, err
	}
	return &countingFile{File: f, fs: c}, nil
}

type countingFile struct {
	afero.File
	fs *countingFs
}

func (f *countingFile) Readdir(n int) ([]os.FileInfo, error) {
	f.fs.reads.Add(1)
	return f.File.Readdir(n)
}

func (f *countingFile) Readdirnames(n int) ([]string, error) {
	f.fs.reads.Add(1)
	return f.File.Readdirnames(n)
}

// On an FTP server with MLST, a poll checks each file it takes with MLST: it reads the folder
// once to list it, not twice more for each file (a poll of 50 files in a folder of 2,000 would
// read 200,000 lines otherwise).
func TestFTPPollChecksEachFileWithoutListingTheFolder(t *testing.T) {
	fs := &countingFs{Fs: afero.NewMemMapFs()}
	for i := range 2000 {
		if err := afero.WriteFile(fs.Fs, fmt.Sprintf("/po-%05d.edi", i), []byte(strings.Repeat("x", 10)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	cfg := startFTPSOn(t, fs)
	var n atomic.Int32
	p := &Poller{Endpoint: "partner", Dial: dialer(t, cfg), Dir: "/", TakeUnstable: true, MaxFiles: 50,
		Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1", PollTimeout: time.Minute,
		Deliver: func(_ context.Context, _ Received) error { n.Add(1); return nil }}
	before := fs.reads.Load()
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 50 {
		t.Fatalf("poll: %d files, %v", len(got), err)
	}
	if reads := fs.reads.Load() - before; reads > 3 {
		t.Fatalf("the folder was read %d times for a poll of 50 files", reads)
	}
}

// A poll that took MaxFiles files hands over to the next one after the last it took: files that
// keep failing at the start of the folder do not keep the others waiting.
func TestPollGoesOnAfterTheLastFileItTook(t *testing.T) {
	s := newStub("a.edi", "b.edi", "c.edi", "d.edi")
	s.failOpen = map[string]bool{"a.edi": true, "b.edi": true}
	p, _ := quarantinePoller(s, func(Received) error { return nil })
	p.MaxFiles = 2
	if got, _ := p.PollOnce(t.Context()); len(got) != 0 {
		t.Fatalf("first poll took %v", got)
	}
	got, _ := p.PollOnce(t.Context())
	if len(got) != 2 || path.Base(got[0].RemotePath) != "c.edi" || path.Base(got[1].RemotePath) != "d.edi" {
		t.Fatalf("second poll took %v; want c.edi and d.edi", got)
	}
}

// A size a server gives beyond int64 is the largest, over every limit, not a negative one.
func TestFTPSizesStayWithinInt64(t *testing.T) {
	if size(math.MaxUint64) != math.MaxInt64 || size(42) != 42 {
		t.Fatal("size")
	}
}

// buggy is an archive whose files meet a bug when they are read.
type buggy struct{ archive.Archive }

type buggyFile struct{ io.Reader }

func (buggyFile) Read([]byte) (int, error) { panic("a bug") }
func (buggyFile) Close() error             { return nil }

func (b buggy) Get(context.Context, archive.Ref) (io.ReadCloser, error) { return buggyFile{}, nil }

// A bug in the middle of an upload leaves neither the upload, which waits for its next bytes, nor the
// session behind.
func TestAnUploadThatMeetsABugLeavesNothingBehind(t *testing.T) {
	cfg := startFTPSOn(t, afero.NewMemMapFs())
	p := &Pusher{Dial: dialer(t, cfg), Dir: "/", Archive: buggy{&archive.Memory{}}}
	before := runtime.NumGoroutine()
	for range 5 {
		var bug *obs.PanicError
		err := obs.Caught(func() error {
			_, err := p.Push(t.Context(), "orders.edi", archive.Ref(strings.Repeat("a", 64)))
			return err
		})
		if !errors.As(err, &bug) {
			t.Fatalf("%v, want the bug", err)
		}
	}
	// The server's own goroutines end after the client's.
	for deadline := time.Now().Add(5 * time.Second); runtime.NumGoroutine() > before+2; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			stacks := make([]byte, 64<<10)
			t.Fatalf("%d goroutines left behind\n%s", runtime.NumGoroutine()-before, stacks[:runtime.Stack(stacks, true)])
		}
	}
}
