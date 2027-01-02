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
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/spf13/afero"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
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

// countingLists counts what the listings of a server give.
type countingLists struct {
	*fake
	lists, entries int
	onList         func()
}

func (c *countingLists) List(dir string) ([]Entry, error) {
	if c.onList != nil {
		c.onList()
	}
	list, err := c.fake.List(dir)
	c.lists, c.entries = c.lists+1, c.entries+len(list)
	return list, err
}

// #852: what a folder costs grows with its files, not with their square: a listing serves the polls of
// the minute that follows it.
func TestABacklogIsNotListedForEveryPoll(t *testing.T) {
	for _, n := range []int{1000, 10_000} {
		files := map[string]string{}
		for i := range n {
			files[fmt.Sprintf("/out/po-%05d.edi", i)] = "UNB+UNOA:3+1'"
		}
		c := &countingLists{fake: newFake(files)}
		var delivered []Received
		p := fakePoller(c.fake, &delivered)
		p.Dial = func(context.Context) (Session, error) { return c, nil }
		p.TakeUnstable = false
		for range n/DefaultMaxFiles + 1 {
			if _, err := p.PollOnce(t.Context()); err != nil {
				t.Fatal(err)
			}
		}
		if len(delivered) != n {
			t.Fatalf("%d files taken of %d", len(delivered), n)
		}
		if c.entries > 3*n {
			t.Errorf("%d files: %d entries listed in %d listings", n, c.entries, c.lists)
		}
		if wait := p.waitAfter(nil, time.Hour); wait != time.Hour {
			t.Errorf("once the folder is empty: the next poll comes after %v", wait)
		}
	}
}

// #793: a folder with more files than a listing may hold is taken all the same, its first files first.
func TestAFolderOverTheLimitOfAListingGoesDown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		files := map[string]string{"/out/00-sub.txt": "not a file to take"}
		for i := range 100 {
			files[fmt.Sprintf("/out/po-%03d.edi", i)] = "UNB+UNOA:3+1'"
		}
		c := &cutLists{fake: newFake(files), most: 30}
		var delivered []Received
		p := fakePoller(c.fake, &delivered)
		p.Dial = func(context.Context) (Session, error) { return c, nil }
		p.TakeUnstable, p.Pattern, p.MaxFiles = false, "*.edi", 10
		var told []int
		p.Cut = func(entries int) { told = append(told, entries) }
		polls := 0
		for ; len(delivered) < 100 && polls < 50; polls++ {
			if _, err := p.PollOnce(t.Context()); err != nil {
				t.Fatal(err)
			}
			time.Sleep(20 * time.Second)
		}
		if len(delivered) != 100 {
			t.Fatalf("%d files of 100 taken in %d polls", len(delivered), polls)
		}
		if !slices.Equal(told, []int{30}) {
			t.Errorf("told of %v, want the 30 entries once", told)
		}
		// Too many that are not files to take: the folder would never go down by itself.
		for i := range 40 {
			c.files[fmt.Sprintf("/out/log-%d.txt", i)] = "x"
		}
		time.Sleep(time.Hour)
		if _, err := p.PollOnce(t.Context()); !errors.Is(err, replies.ErrTooLong) {
			t.Errorf("a folder whose first entries are not to take: %v, want %v", err, replies.ErrTooLong)
		}
	})
}

// In a folder over the limit that also holds files of other names, a new file may be behind them for
// ever: no poll of it is clean, so that the alerts speak, and the log says it once.
func TestAFolderOverTheLimitWithOtherFilesIsNeverClean(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		files := map[string]string{}
		for i := range 40 {
			files[fmt.Sprintf("/out/log-%02d.txt", i)] = "x"
		}
		c := &cutLists{fake: newFake(files), most: 30}
		var delivered []Received
		p := fakePoller(c.fake, &delivered)
		p.Dial = func(context.Context) (Session, error) { return c, nil }
		p.TakeUnstable, p.Pattern = false, "*.edi"
		told, clean := 0, 0
		p.Cut = func(int) { told++ }
		p.Polled = func(ok bool) {
			if ok {
				clean++
			}
		}
		for i := range 48 { // every other poll finds a new file, before the others or behind them
			c.files[fmt.Sprintf("/out/%s-%02d.edi", []string{"a", "z"}[i/2%2], i/2)] = "UNB+UNOA:3+1'"
			_, _ = p.PollOnce(t.Context())
			time.Sleep(5 * time.Minute)
		}
		if len(delivered) != 12 || told != 1 || clean != 0 {
			t.Errorf("%d files taken, told %d times, %d clean polls; want the 12 in sight, once, and none", len(delivered), told, clean)
		}
		for i := range 20 { // a person sorts the folder out
			delete(c.files, fmt.Sprintf("/out/log-%02d.txt", i))
		}
		for range 5 {
			if _, err := p.PollOnce(t.Context()); err != nil {
				t.Fatal(err)
			}
			time.Sleep(5 * time.Minute)
		}
		if len(delivered) != 24 || clean == 0 {
			t.Errorf("once sorted out: %d files of 24 taken, %d clean polls", len(delivered), clean)
		}
	})
}

// cutLists gives the first entries of a folder, in the order of their names.
type cutLists struct {
	*fake
	most int
}

func (c *cutLists) List(dir string) ([]Entry, error) {
	entries, err := c.fake.List(dir)
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Name, b.Name) })
	if len(entries) > c.most {
		return entries[:c.most], errListing
	}
	return entries, err
}

// The files a poll did not get to are listed again after a minute; and one that changed or went since
// its listing is not taken as it was.
func TestAListingDoesNotServeForLong(t *testing.T) {
	c := &countingLists{fake: newFake(map[string]string{"/out/a.edi": "1", "/out/b.edi": "2", "/out/c.edi": "3", "/out/d.edi": "4"})}
	var delivered []Received
	p := fakePoller(c.fake, &delivered)
	p.Dial = func(context.Context) (Session, error) { return c, nil }
	p.MaxFiles, p.TakeUnstable = 1, true
	poll := func(want string) {
		t.Helper()
		before := len(delivered)
		_, _ = p.PollOnce(t.Context())
		got := ""
		for _, r := range delivered[before:] {
			got += path.Base(r.RemotePath)
		}
		if got != want {
			t.Errorf("took %q, want %q", got, want)
		}
	}
	poll("a.edi")
	p.listed = p.listed.Add(-listingLasts)
	poll("b.edi") // after another listing, and where the last poll stopped
	if c.lists != 2 {
		t.Errorf("%d listings, want 2", c.lists)
	}
	c.files["/out/c.edi"], c.mtime["/out/c.edi"] = "3, and more", time.Now()
	poll("")
	delete(c.files, "/out/d.edi")
	poll("")
	if c.lists != 2 || !c.has("/out/c.edi") {
		t.Errorf("%d listings, files %v", c.lists, c.files)
	}
	poll("c.edi")
}

// #909: a poll that stops early, as the intake asked to wait, has seen the files behind the one it
// stopped at: the next one takes them, rather than find them new.
func TestThePollAfterOneThatStoppedTakesTheRest(t *testing.T) {
	files := map[string]string{}
	for i := range 50 {
		files[fmt.Sprintf("/out/po-%02d.edi", i)] = "UNB+UNOA:3+1'"
	}
	f := newFake(files)
	quota := 0
	var delivered int
	p := fakePoller(f, &[]Received{})
	p.TakeUnstable = false
	p.Deliver = func(context.Context, Received) error {
		if quota == 0 {
			return retry.After(errors.New("intake answered 429"), time.Minute)
		}
		quota--
		delivered++
		return nil
	}
	for poll, want := range []int{0, 20, 40, 50} { // the first only looks
		quota = 20
		_, _ = p.PollOnce(t.Context())
		if delivered != want {
			t.Fatalf("%d files taken after %d polls, want %d", delivered, poll+1, want)
		}
	}
}

// #879: a file that the server lists with another time at every poll is told of once, and counted as
// long as it goes on.
func TestAFileThatChangesAtEveryPollIsToldOf(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := &countingLists{fake: newFake(map[string]string{"/out/log.csv": "1", "/out/steady.csv": "2"})}
		var writing atomic.Bool
		writing.Store(true)
		c.onList = func() {
			if writing.Load() {
				c.mtime["/out/log.csv"] = time.Now()
			}
		}
		var delivered []Received
		p := fakePoller(c.fake, &delivered)
		p.Dial = func(context.Context) (Session, error) { return c, nil }
		p.TakeUnstable = false
		var mu sync.Mutex
		var told []string
		count := -1
		p.Changing = func(name string, files int) {
			mu.Lock()
			defer mu.Unlock()
			if count = files; name != "" {
				told = append(told, name)
			}
		}
		check := func(when string, names []string, files int) {
			t.Helper()
			mu.Lock()
			defer mu.Unlock()
			if !slices.Equal(told, names) || count != files {
				t.Errorf("%s: told of %v, %d files; want %v, %d", when, told, count, names, files)
			}
		}
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		wg.Go(func() { _ = p.Run(ctx, 5*time.Minute, nil) })
		time.Sleep(50 * time.Minute)
		check("before an hour", nil, 0)
		time.Sleep(3 * time.Hour)
		check("after hours", []string{"log.csv"}, 1)
		writing.Store(false)
		time.Sleep(15 * time.Minute)
		check("once it is written", []string{"log.csv"}, 0)
		stop()
		wg.Wait()
		if len(delivered) != 2 {
			t.Errorf("%d files taken in the end, want both", len(delivered))
		}
	})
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
