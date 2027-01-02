package dropfolder

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func files(t *testing.T, dir string) []string {
	t.Helper()
	var names []string
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			rel, _ := filepath.Rel(dir, p)
			names = append(names, filepath.ToSlash(rel))
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func TestWriteIsAtomicAndNeverOverwrites(t *testing.T) {
	c := Config{Dir: t.TempDir()}
	if err := Write(t.Context(), c, "order.csv", strings.NewReader("a;b\n")); err != nil {
		t.Fatal(err)
	}
	if got := files(t, c.Dir); len(got) != 1 || got[0] != "order.csv" {
		t.Fatalf("folder holds %v, want order.csv and no temporary file", got)
	}
	if err := Write(t.Context(), c, "order.csv", strings.NewReader("other")); !errors.Is(err, ErrExists) {
		t.Fatalf("got %v, want ErrExists", err)
	}
	if b, _ := os.ReadFile(filepath.Join(c.Dir, "order.csv")); string(b) != "a;b\n" {
		t.Fatalf("content %q", b)
	}
	if got := files(t, c.Dir); len(got) != 1 {
		t.Fatalf("a failed write left %v", got)
	}
}

// The longest name a delivery may have is written to a folder, its temporary name and its marker
// included, within the 255 bytes a file system allows a name (#472).
func TestTheLongestDeliveryNameIsWritten(t *testing.T) {
	name := strings.Repeat("é", (MaxDeliveryNameBytes-4)/2) + ".edi"
	if len(name) != MaxDeliveryNameBytes || CheckDeliveryName(name) != nil {
		t.Fatalf("a name of %d bytes: %v", len(name), CheckDeliveryName(name))
	}
	for _, c := range []Config{{Dir: t.TempDir()}, {Dir: t.TempDir(), Pickup: PickupMarker, MarkerSuffix: ".ready"}} {
		if err := c.Validate(); err != nil {
			t.Fatal(err)
		}
		if err := Write(t.Context(), c, name, strings.NewReader("UNH+1+ORDERS'")); err != nil {
			t.Fatalf("pickup %q: %v", c.Pickup, err)
		}
		if b, err := os.ReadFile(filepath.Join(c.Dir, name)); err != nil || string(b) != "UNH+1+ORDERS'" {
			t.Fatalf("pickup %q: %q, %v", c.Pickup, b, err)
		}
	}
	if CheckDeliveryName(strings.Repeat("a", MaxDeliveryNameBytes+1)) == nil {
		t.Fatal("a name over MaxDeliveryNameBytes")
	}
}

func TestWriteRejectsPathTraversal(t *testing.T) {
	c := Config{Dir: t.TempDir()}
	for _, name := range []string{"../escape.csv", "sub/x.csv", "..", ".hidden", "/etc/passwd", `a\b`} {
		if err := Write(t.Context(), c, name, strings.NewReader("x")); err == nil {
			t.Errorf("name %q accepted", name)
		}
	}
	// A symbolic link to a file outside the folder is never read.
	secret := filepath.Join(t.TempDir(), "secret.csv")
	if err := os.WriteFile(secret, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(c.Dir, "evil.csv")); err != nil {
		t.Skip(err)
	}
	w := &Watcher{Config: c, Archive: &archive.Memory{},
		Deliver: func(context.Context, Received) error { t.Error("read through a link"); return nil }}
	for range 2 {
		if _, err := w.Scan(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
}

func TestStablePickupWaitsForAnUnchangedFile(t *testing.T) {
	dir := t.TempDir()
	a := &archive.Memory{}
	var delivered []Received
	w := &Watcher{Config: Config{Dir: dir, Pattern: "*.csv"}, Archive: a,
		Deliver: func(_ context.Context, r Received) error { delivered = append(delivered, r); return nil }}
	p := filepath.Join(dir, "invoice.csv")
	if err := os.WriteFile(p, []byte("half"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := w.Scan(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("first scan took %v, %v", got, err)
	}
	// The ERP is still writing: the size changes between scans.
	if err := os.WriteFile(p, []byte("half and the rest"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _ := w.Scan(t.Context()); len(got) != 0 {
		t.Fatalf("took a changing file: %v", got)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := w.Scan(t.Context())
	if err != nil || len(got) != 1 || got[0].Name != "invoice.csv" || got[0].Size != 17 {
		t.Fatalf("got %v, %v", got, err)
	}
	if fs := files(t, dir); len(fs) != 2 || fs[0] != "done/invoice.csv" || fs[1] != "notes.txt" {
		t.Fatalf("folder holds %v", fs)
	}
}

func TestMarkerPickupAndFailedDelivery(t *testing.T) {
	dir := t.TempDir()
	c := Config{Dir: dir, Pickup: PickupMarker}
	if err := Write(t.Context(), c, "desadv.xml", strings.NewReader("<x/>")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "unannounced.xml"), []byte("y"), 0o600); err != nil {
		t.Fatal(err)
	}
	fail := true
	w := &Watcher{Config: c, Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error {
			if fail {
				return errors.New("queue down")
			}
			return nil
		}}
	if got, err := w.Scan(t.Context()); err == nil || len(got) != 0 {
		t.Fatalf("got %v, %v; want the delivery error", got, err)
	}
	fail = false
	if got, err := w.Scan(t.Context()); err != nil || len(got) != 1 || got[0].Name != "desadv.xml" {
		t.Fatalf("got %v, %v", got, err)
	}
	if fs := files(t, dir); len(fs) != 2 || fs[0] != "done/desadv.xml" || fs[1] != "unannounced.xml" {
		t.Fatalf("folder holds %v", fs)
	}
}

func TestRefusedFilesMoveToTheErrorFolder(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "huge.csv"), []byte("too big"), 0o600); err != nil {
		t.Fatal(err)
	}
	w := &Watcher{Config: Config{Dir: dir}, Archive: &archive.Memory{MaxSize: 3},
		Deliver: func(context.Context, Received) error { t.Error("delivered"); return nil }}
	_, _ = w.Scan(t.Context())
	if _, err := w.Scan(t.Context()); err == nil {
		t.Fatal("no error for a refused file")
	}
	if fs := files(t, dir); len(fs) != 1 || fs[0] != "error/huge.csv" {
		t.Fatalf("folder holds %v", fs)
	}
}

func TestConfigValidation(t *testing.T) {
	for _, c := range []Config{{Dir: "relative"}, {Dir: "/x", Pickup: "soon"}, {Dir: "/x", DoneDir: "../up"}, {Dir: "/x", Pattern: "["}} {
		if err := c.Validate(); err == nil {
			t.Errorf("%+v accepted", c)
		}
	}
}

// rewriting is an archive that lets the test change the file while it is being read.
type rewriting struct {
	archive.Memory
	during func()
}

func (r *rewriting) Put(ctx context.Context, src io.Reader) (archive.Ref, int64, error) {
	if r.during != nil {
		r.during()
		r.during = nil
	}
	return r.Memory.Put(ctx, src)
}

func TestAFileRewrittenWhileReadIsLeftForTheNextScan(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "order.csv")
	if err := os.WriteFile(p, []byte("v1"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := &rewriting{}
	var delivered []Received
	w := &Watcher{Config: Config{Dir: dir}, Archive: a, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(_ context.Context, r Received) error { delivered = append(delivered, r); return nil }}
	if _, err := w.Scan(t.Context()); err != nil {
		t.Fatal(err)
	}
	a.during = func() {
		if err := os.WriteFile(p, []byte("version 2"), 0o600); err != nil {
			t.Error(err)
		}
	}
	if _, err := w.Scan(t.Context()); err != nil || len(delivered) != 0 {
		t.Fatalf("took a file rewritten during the read: %v, %v", delivered, err)
	}
	for range 2 {
		if _, err := w.Scan(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(delivered) != 1 || delivered[0].Size != 9 {
		t.Fatalf("delivered %v, want version 2 once", delivered)
	}
}

// flakyArchive fails its first Put, like a backend briefly unreachable.
type flakyArchive struct {
	archive.Memory
	failed bool
}

func (f *flakyArchive) Put(ctx context.Context, r io.Reader) (archive.Ref, int64, error) {
	if !f.failed {
		f.failed = true
		return "", 0, errors.New("disk full")
	}
	return f.Memory.Put(ctx, r)
}

func TestATransientArchiveFailureLeavesTheFileInPlace(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "order.csv"), []byte("a;b"), 0o600); err != nil {
		t.Fatal(err)
	}
	var delivered []Received
	w := &Watcher{Config: Config{Dir: dir}, Archive: &flakyArchive{},
		Deliver: func(_ context.Context, r Received) error { delivered = append(delivered, r); return nil }}
	_, _ = w.Scan(t.Context()) // first sighting
	if _, err := w.Scan(t.Context()); err == nil {
		t.Fatal("no error for the archive failure")
	}
	if fs := files(t, dir); len(fs) != 1 || fs[0] != "order.csv" {
		t.Fatalf("folder holds %v, want order.csv left in place", fs)
	}
	if _, err := w.Scan(t.Context()); err != nil || len(delivered) != 1 {
		t.Fatalf("next scan: %v, %v", delivered, err)
	}
}

// What a name of the folder holds can change between the scan and the read: a FIFO, which a plain
// open would wait on for ever, and a folder are refused at once; a link is not the file listed.
func TestAFileIsOpenedOnlyWhenItIsOne(t *testing.T) {
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "fifo.edi"), 0o600); err != nil {
		t.Skipf("no FIFO here: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "real.edi"), []byte("UNB'"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real.edi", filepath.Join(dir, "link.edi")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "folder.edi"), 0o750); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	delivered := false
	w := &Watcher{Config: Config{Dir: dir, DoneDir: "done"}, Archive: &archive.Memory{},
		Deliver: func(context.Context, Received) error { delivered = true; return nil }}
	for _, name := range []string{"fifo.edi", "link.edi", "folder.edi"} {
		done := make(chan error, 1)
		go func() { done <- w.take(t.Context(), root, nil, name, observation{size: 4}, nil, &Received{}) }()
		select {
		case err := <-done:
			if delivered || err == nil && name != "link.edi" {
				t.Errorf("%s: %v, delivered %v", name, err, delivered)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: the scan waits on it", name)
		}
	}
	info, err := os.Lstat(filepath.Join(dir, "real.edi"))
	if err != nil {
		t.Fatal(err)
	}
	if err := w.take(t.Context(), root, nil, "real.edi", observation{info.Size(), info.ModTime()}, nil, &Received{}); err != nil || !delivered {
		t.Errorf("the file: %v, delivered %v", err, delivered)
	}
}

// #682: an ERP that exports under one fixed name writes the next file while the intake answers for
// this one. The next file is left for the next scan, whether this one was taken or refused.
func TestTheFileWrittenDuringTheIntakeCallIsNotMovedUnread(t *testing.T) {
	for _, refused := range []bool{false, true} {
		dir := t.TempDir()
		c := Config{Dir: dir}
		if err := c.Validate(); err != nil {
			t.Fatal(err)
		}
		write := func(content string) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(dir, "despatch.csv"), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		store := &archive.Memory{}
		var taken []string
		w := &Watcher{Config: c, Archive: store, Quarantine: &quarantine.Policy{Store: &quarantine.Memory{}},
			Deliver: func(ctx context.Context, r Received) error {
				body, err := store.Get(ctx, r.Ref)
				if err != nil {
					return err
				}
				content, _ := io.ReadAll(body)
				taken = append(taken, string(content))
				if len(taken) > 1 {
					return nil
				}
				write("the second file")
				if refused {
					return retry.Permanent(errors.New("intake answered 413"))
				}
				return nil
			}}
		write("the first")
		for range 4 { // seen, taken, seen, taken
			if _, err := w.Scan(t.Context()); err != nil && !refused {
				t.Fatal(err)
			}
		}
		if fmt.Sprint(taken) != "[the first the second file]" {
			t.Errorf("refused %v: taken %v, want both files", refused, taken)
		}
		if _, err := os.Stat(filepath.Join(dir, "done", "despatch.csv")); err != nil {
			t.Errorf("refused %v: the second file is not in done once taken: %v", refused, err)
		}
	}
}

// A file replaced between the last look and the move is put back.
func TestAFileMovedInPlaceOfAnotherIsPutBack(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	file := filepath.Join(dir, "despatch.csv")
	if err := os.WriteFile(file, []byte("first"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(file)
	if err != nil {
		t.Fatal(err)
	}
	listed := observation{info.Size(), info.ModTime()}
	if err := os.WriteFile(file, []byte("the second"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := moveListed(root, "despatch.csv", "done", listed); !errors.Is(err, errRewritten) {
		t.Fatalf("got %v, want the file left", err)
	}
	// As if it had been replaced right after that look; then on a share without hard links.
	withLinks := link
	defer func() { link = withLinks }()
	for _, link = range []func(*os.Root, string, string) error{withLinks, func(*os.Root, string, string) error { return syscall.EPERM }} {
		where, err := moveAsideTo(root, "despatch.csv", "done")
		if err != nil {
			t.Fatal(err)
		}
		if err := putBack(root, "despatch.csv", where, listed); !errors.Is(err, errRewritten) {
			t.Fatalf("got %v, want the file put back", err)
		}
	}
	if content, err := os.ReadFile(file); err != nil || string(content) != "the second" {
		t.Fatalf("the folder holds %q, %v", content, err)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "done", "*")); len(left) != 0 {
		t.Errorf("left in done: %v", left)
	}
}
