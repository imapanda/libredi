package archive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"math/rand/v2"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// crashDisk is a file system in memory that forgets, when the power goes, what was not flushed. It
// is as harsh as POSIX allows: the bytes of a file are safe once the file is flushed, a name once the
// folder that holds it is flushed, and everything else may or may not be there afterwards, each on
// its own. packages/archive/src/crash-disk.ts is the same model for the TypeScript implementation.
type crashDisk struct {
	root    *node
	steps   []string
	stopAt  int   // the step (from 1) the process stops at; zero for never
	failAt  int   // the step that fails with fault
	fault   error // nil with failAt: a write that says it stored every byte, and stored half of them
	stopped bool
}

type node struct {
	folder         bool
	bytes, flushed []byte
	names, safe    map[string]*node // the names of a folder, and those a power cut cannot take
}

var errStopped = errors.New("stopped for a test")

func newFolder() *node {
	return &node{folder: true, names: map[string]*node{}, safe: map[string]*node{}}
}

func (d *crashDisk) step(name string) error {
	if d.stopped {
		return errStopped
	}
	d.steps = append(d.steps, name)
	if len(d.steps) == d.stopAt {
		d.stopped = true
		return errStopped
	}
	if len(d.steps) == d.failAt && d.fault != nil {
		return &fs.PathError{Op: name, Path: "made up for a test", Err: d.fault}
	}
	return nil
}

// restart starts a process again on the disk as it is: the system did not stop, nothing is lost.
func (d *crashDisk) restart() {
	d.steps, d.stopAt, d.failAt, d.fault, d.stopped = nil, 0, 0, nil, false
}

// afterPowerCut is the disk as the system finds it; kept says what was written in time.
func (d *crashDisk) afterPowerCut(kept func() bool) *crashDisk {
	known := map[*node]*node{}
	var survive func(n *node) *node
	survive = func(n *node) *node {
		if s, ok := known[n]; ok {
			return s
		}
		if !n.folder {
			s := &node{bytes: n.flushed}
			if !bytes.Equal(n.bytes, n.flushed) && kept() {
				s.bytes = n.bytes
				if kept() {
					s.bytes = n.bytes[:len(n.bytes)/2]
				}
			}
			s.flushed = s.bytes
			known[n] = s
			return s
		}
		s := newFolder()
		known[n] = s
		all := maps.Clone(n.safe)
		maps.Copy(all, n.names)
		for _, name := range slices.Sorted(maps.Keys(all)) {
			found := n.safe[name]
			if after := n.names[name]; after != found && kept() {
				found = after
			}
			if found != nil {
				s.names[name] = survive(found)
			}
		}
		s.safe = maps.Clone(s.names)
		return s
	}
	return &crashDisk{root: survive(d.root)}
}

func (d *crashDisk) find(p string) *node {
	n := d.root
	for _, name := range strings.Split(strings.Trim(p, "/"), "/") {
		if n == nil || name == "" {
			return n
		}
		n = n.names[name]
	}
	return n
}

// files are the files under a folder, by path: what any process sees now.
func (d *crashDisk) files(p string) map[string][]byte {
	found := map[string][]byte{}
	var walk func(n *node, at string)
	walk = func(n *node, at string) {
		if n != nil && !n.folder {
			found[at] = n.bytes
		} else if n != nil {
			for name, child := range n.names {
				walk(child, at+"/"+name)
			}
		}
	}
	walk(d.find(p), p)
	return found
}

func (d *crashDisk) MkdirAll(p string) error {
	n, at := d.root, ""
	for _, name := range strings.Split(strings.Trim(p, "/"), "/") {
		at += "/" + name
		if n.names[name] == nil {
			if err := d.step("mkdir " + at); err != nil {
				return err
			}
			n.names[name] = newFolder()
		}
		n = n.names[name]
	}
	return nil
}

func (d *crashDisk) Create(p string) (writeFile, error) {
	if err := d.step("create " + p); err != nil {
		return nil, err
	}
	folder := d.find(path.Dir(p))
	if folder == nil {
		return nil, fs.ErrNotExist
	}
	n := &node{}
	folder.names[path.Base(p)] = n
	return &crashFile{d: d, n: n, path: p}, nil
}

func (d *crashDisk) Open(p string) (readFile, error) {
	if err := d.step("open " + p); err != nil {
		return nil, err
	}
	n := d.find(p)
	if n == nil {
		return nil, fs.ErrNotExist
	}
	return &crashFile{d: d, n: n, path: p}, nil
}

func (d *crashDisk) Stat(p string) (fs.FileInfo, error) {
	if err := d.step("stat " + p); err != nil {
		return nil, err
	}
	n := d.find(p)
	if n == nil {
		return nil, fs.ErrNotExist
	}
	return size(len(n.bytes)), nil
}

func (d *crashDisk) Touch(p string) error { return d.step("touch " + p) }

// Lstat is Stat: there are no links here.
func (d *crashDisk) Lstat(p string) (fs.FileInfo, error) { return d.Stat(p) }

func (d *crashDisk) Link(from, to string) error {
	if err := d.step("link " + to); err != nil {
		return err
	}
	if d.find(to) != nil {
		return fs.ErrExist
	}
	d.find(path.Dir(to)).names[path.Base(to)] = d.find(from)
	return nil
}

func (d *crashDisk) Rename(from, to string) error {
	if err := d.step("rename " + to); err != nil {
		return err
	}
	d.find(path.Dir(to)).names[path.Base(to)] = d.find(from)
	delete(d.find(path.Dir(from)).names, path.Base(from))
	return nil
}

func (d *crashDisk) Remove(p string) error {
	if err := d.step("remove " + p); err != nil {
		return err
	}
	delete(d.find(path.Dir(p)).names, path.Base(p))
	return nil
}

func (d *crashDisk) SyncDir(p string) error {
	if err := d.step("flush " + p); err != nil {
		return err
	}
	n := d.find(p)
	if n == nil {
		return fs.ErrNotExist
	}
	n.safe = maps.Clone(n.names)
	return nil
}

type crashFile struct {
	d    *crashDisk
	n    *node
	path string
	at   int
}

func (f *crashFile) Write(p []byte) (int, error) {
	half := append(slices.Clone(f.n.bytes), p[:len(p)/2]...)
	if err := f.d.step("write " + f.path); err != nil {
		f.n.bytes = half // the disk took a part before the process, or the disk, stopped
		return len(p) / 2, err
	}
	if len(f.d.steps) == f.d.failAt {
		f.n.bytes = half
		return len(p), nil
	}
	f.n.bytes = append(slices.Clone(f.n.bytes), p...)
	return len(p), nil
}

func (f *crashFile) Read(p []byte) (int, error) {
	if err := f.d.step("read " + f.path); err != nil {
		return 0, err
	}
	n := copy(p, f.n.bytes[f.at:])
	f.at += n
	if n == 0 {
		return 0, io.EOF
	}
	return n, nil
}

func (f *crashFile) Sync() error {
	if err := f.d.step("flush " + f.path); err != nil {
		return err
	}
	f.n.flushed = f.n.bytes
	return nil
}

func (f *crashFile) Close() error               { return f.d.step("close " + f.path) }
func (f *crashFile) Stat() (fs.FileInfo, error) { return size(len(f.n.bytes)), nil }

// size is the information of a file of that size.
type size int64

func (s size) Name() string     { return "" }
func (s size) Size() int64      { return int64(s) }
func (size) Mode() fs.FileMode  { return 0o440 }
func (size) ModTime() time.Time { return time.Time{} }
func (size) IsDir() bool        { return false }
func (size) Sys() any           { return nil }

const crashRoot = "/archive"

var crashOrder = []byte(strings.Repeat("UNB+UNOA:3+SENDER+RECIPIENT'UNZ+0+1'", 4))

func refOf(b []byte) Ref {
	sum := sha256.Sum256(b)
	return Ref(hex.EncodeToString(sum[:]))
}

// installedDisk has the folder of an archive that no service has used yet, as an installation leaves it.
func installedDisk() *crashDisk {
	d := &crashDisk{root: newFolder()}
	d.root.names[path.Base(crashRoot)] = newFolder()
	d.root.safe = maps.Clone(d.root.names)
	return d
}

// existingDisk is the disk of an archive that was there before, with its folders flushed.
func existingDisk(t *testing.T, contents ...[]byte) *crashDisk {
	t.Helper()
	d := installedDisk()
	a := &Filesystem{Root: crashRoot, disk: d}
	for _, content := range contents {
		if _, _, err := a.Put(t.Context(), bytes.NewReader(content)); err != nil {
			t.Fatal(err)
		}
	}
	return d.afterPowerCut(func() bool { return true })
}

// partial is the first object of a disk that is not whole, whatever happened.
func partial(d *crashDisk) string {
	for p, b := range d.files(crashRoot + "/objects") {
		if path.Base(p) != string(refOf(b)) {
			return fmt.Sprintf("%s holds %d bytes of something else", p, len(b))
		}
	}
	return ""
}

func putOrder(ctx context.Context, d *crashDisk) error {
	_, _, err := (&Filesystem{Root: crashRoot, disk: d}).Put(ctx, bytes.NewReader(crashOrder))
	return err
}

// neighbour is a content whose object goes to the folder of crashOrder's.
var neighbour = sync.OnceValue(func() []byte {
	for i := 0; ; i++ {
		if b := fmt.Appendf(nil, "neighbour %d", i); refOf(b)[:4] == refOf(crashOrder)[:4] {
			return b
		}
	}
})

// A process flushes the folders above an object once: the second object of a folder is as safe as the
// first.
func TestTheSecondObjectOfAFolderThatStopsAtAnyStep(t *testing.T) {
	for step := 1; ; step++ {
		d := installedDisk()
		a := &Filesystem{Root: crashRoot, disk: d}
		if _, _, err := a.Put(t.Context(), bytes.NewReader(neighbour())); err != nil {
			t.Fatal(err)
		}
		d.restart()
		d.stopAt = step
		_, _, err := a.Put(t.Context(), bytes.NewReader(crashOrder))
		reached := len(d.steps) >= step
		for seed := range uint64(20) {
			random := rand.New(rand.NewPCG(seed, 0))
			after := d.afterPowerCut(func() bool { return seed > 0 && random.IntN(2) == 0 })
			if broken := partial(after); broken != "" {
				t.Fatalf("step %d, seed %d: %s", step, seed, broken)
			}
			b := &Filesystem{Root: crashRoot, disk: after}
			if _, lost := b.Stat(t.Context(), refOf(neighbour())); lost != nil {
				t.Fatalf("step %d, seed %d: the first object: %v", step, seed, lost)
			}
			if _, lost := b.Stat(t.Context(), refOf(crashOrder)); err == nil && lost != nil {
				t.Fatalf("step %d, seed %d: acknowledged, then lost: %v", step, seed, lost)
			}
		}
		if !reached {
			return
		}
	}
}

// Whatever step the process, the power or the disk stops at, an object is whole or absent, and there
// once it was acknowledged.
func TestAWriteThatStopsAtAnyStep(t *testing.T) {
	for _, scenario := range []struct {
		name string
		disk func(*testing.T) *crashDisk
	}{
		{"first object", func(*testing.T) *crashDisk { return installedDisk() }},
		{"new folder", func(t *testing.T) *crashDisk { return existingDisk(t, []byte("another file")) }},
		{"already there", func(t *testing.T) *crashDisk { return existingDisk(t, crashOrder) }},
	} {
		// after checks a disk once the power is back, and that the archive goes on.
		after := func(t *testing.T, d *crashDisk, stored bool, when string) {
			t.Helper()
			if broken := partial(d); broken != "" {
				t.Fatalf("%s: %s", when, broken)
			}
			a := &Filesystem{Root: crashRoot, disk: d}
			if _, err := a.Stat(t.Context(), refOf(crashOrder)); stored && err != nil {
				t.Fatalf("%s: acknowledged, then lost: %v", when, err)
			}
			if err := putOrder(t.Context(), d); err != nil {
				t.Fatalf("%s: the next write: %v", when, err)
			}
			if r, err := a.Get(t.Context(), refOf(crashOrder)); err != nil {
				t.Fatalf("%s: %v", when, err)
			} else if b, err := io.ReadAll(r); err != nil || !bytes.Equal(b, crashOrder) {
				t.Fatalf("%s: read %q, %v", when, b, err)
			}
		}
		nothingKept := func() bool { return false }

		t.Run(scenario.name+", power cut", func(t *testing.T) {
			for step := 1; ; step++ {
				d := scenario.disk(t)
				d.stopAt = step
				stored := putOrder(t.Context(), d) == nil
				when := fmt.Sprintf("step %d (%s)", step, d.steps[len(d.steps)-1])
				after(t, d.afterPowerCut(nothingKept), stored, when+", nothing kept")
				after(t, d.afterPowerCut(func() bool { return true }), stored, when+", all kept")
				for seed := range uint64(30) {
					random := rand.New(rand.NewPCG(seed, 0))
					after(t, d.afterPowerCut(func() bool { return random.IntN(2) == 0 }), stored, fmt.Sprintf("%s, seed %d", when, seed))
				}
				if len(d.steps) < step {
					if !stored {
						t.Fatal("a write that nothing stopped failed")
					}
					return
				}
			}
		})

		t.Run(scenario.name+", process killed, then the next writer", func(t *testing.T) {
			for step := 1; ; step++ {
				d := scenario.disk(t)
				d.stopAt = step
				_ = putOrder(t.Context(), d)
				reached := len(d.steps) >= step
				when := fmt.Sprintf("killed at step %d (%s)", step, d.steps[len(d.steps)-1])
				d.restart()
				if broken := partial(d); broken != "" {
					t.Fatalf("%s: %s", when, broken)
				}
				if err := putOrder(t.Context(), d); err != nil {
					t.Fatalf("%s: %v", when, err)
				}
				after(t, d.afterPowerCut(nothingKept), true, when)
				if !reached {
					return
				}
			}
		})

		t.Run(scenario.name+", the disk fails", func(t *testing.T) {
			failures := 0
			for step := 1; ; step++ {
				d := scenario.disk(t)
				d.failAt, d.fault = step, syscall.EIO
				err := putOrder(t.Context(), d)
				reached := len(d.steps) >= step
				when := fmt.Sprintf("EIO at step %d (%s)", step, d.steps[min(step, len(d.steps))-1])
				if err != nil {
					failures++
					if !errors.Is(err, ErrUnavailable) || !errors.Is(err, syscall.EIO) {
						t.Fatalf("%s: %v, want ErrUnavailable and its cause", when, err)
					}
				}
				d.restart()
				if broken := partial(d); broken != "" {
					t.Fatalf("%s: %s", when, broken)
				}
				after(t, d.afterPowerCut(nothingKept), err == nil, when)
				if !reached {
					break
				}
			}
			if failures < 6 {
				t.Fatalf("only %d steps failed: the faults are not where the write is", failures)
			}
		})
	}
}

func TestADiskThatLosesBytesStoresNothing(t *testing.T) {
	d := &crashDisk{root: newFolder()}
	if err := putOrder(t.Context(), d); err != nil {
		t.Fatal(err)
	}
	write := slices.IndexFunc(d.steps, func(s string) bool { return strings.HasPrefix(s, "write") }) + 1

	d = &crashDisk{root: newFolder(), failAt: write} // no fault: the write says it is fine
	if err := putOrder(t.Context(), d); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("a write that lost half its bytes: %v, want ErrUnavailable", err)
	}
	if left := d.files(crashRoot); len(left) != 0 {
		t.Fatalf("left behind: %v", slices.Collect(maps.Keys(left)))
	}
}

// A disk that fails under a reader says nothing of the object: the error is not ErrCorrupted, which
// is for good. And an archive that is not there is not an archive without the object.
func TestAnArchiveThatFailsIsNotAMissingOrDamagedObject(t *testing.T) {
	d := existingDisk(t, crashOrder)
	a := &Filesystem{Root: crashRoot, disk: d}
	r, err := a.Get(t.Context(), refOf(crashOrder))
	if err != nil {
		t.Fatal(err)
	}
	d.failAt, d.fault = len(d.steps)+1, syscall.EIO
	if b, err := io.ReadAll(r); !errors.Is(err, ErrUnavailable) || errors.Is(err, ErrCorrupted) || len(b) != 0 {
		t.Fatalf("a read that fails: %q, %v, want ErrUnavailable", b, err)
	}

	a.disk = &crashDisk{root: newFolder()} // the volume went, and left an empty mount point
	if _, err := a.Get(t.Context(), refOf(crashOrder)); !errors.Is(err, ErrUnavailable) || errors.Is(err, ErrNotFound) {
		t.Fatalf("Get without a volume: %v, want ErrUnavailable", err)
	}
	if _, err := a.Stat(t.Context(), refOf(crashOrder)); !errors.Is(err, ErrUnavailable) || errors.Is(err, ErrNotFound) {
		t.Fatalf("Stat without a volume: %v, want ErrUnavailable", err)
	}
	// Nothing is stored in the mount point, where the volume would hide it when it comes back.
	if _, _, err := a.Put(t.Context(), bytes.NewReader(crashOrder)); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Put without a volume: %v, want ErrUnavailable", err)
	}
	if left := a.disk.(*crashDisk).root.names; len(left) != 0 {
		t.Fatalf("Put without a volume made %v", slices.Collect(maps.Keys(left)))
	}
}

// Replicas and goroutines store the same bytes at once, on a real disk, with a damaged copy there or
// not: each is told that they are stored, and they are.
func TestManyWritersOfTheSameBytes(t *testing.T) {
	for _, damaged := range []bool{false, true} {
		root := t.TempDir()
		stored := filepath.Join(root, "objects", string(refOf(crashOrder)[:2]), string(refOf(crashOrder)[2:4]), string(refOf(crashOrder)))
		if damaged {
			lay(t, root, filepath.Join("objects", string(refOf(crashOrder)[:2]), string(refOf(crashOrder)[2:4]), string(refOf(crashOrder))), []byte("half"))
		}
		replicas := []*Filesystem{{Root: root}, {Root: root}, {Root: root}}
		var wg sync.WaitGroup
		for i := range 24 {
			wg.Go(func() {
				a := replicas[i%len(replicas)]
				ref, _, err := a.Put(t.Context(), bytes.NewReader(crashOrder))
				if err != nil || ref != refOf(crashOrder) {
					t.Errorf("writer %d: %s, %v", i, ref, err)
					return
				}
				r, err := a.Get(t.Context(), ref)
				if err != nil {
					t.Errorf("writer %d: %v", i, err)
					return
				}
				defer func() { _ = r.Close() }()
				if b, err := io.ReadAll(r); err != nil || !bytes.Equal(b, crashOrder) {
					t.Errorf("writer %d reads %d bytes, %v", i, len(b), err)
				}
			})
		}
		wg.Wait()
		if b, err := os.ReadFile(stored); err != nil || !bytes.Equal(b, crashOrder) {
			t.Fatalf("damaged %v: the object holds %d bytes, %v", damaged, len(b), err)
		}
		if left, _ := os.ReadDir(filepath.Join(root, "tmp")); len(left) != 0 {
			t.Fatalf("temporary files left: %v", left)
		}
	}
}
