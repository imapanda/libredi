package archive

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
	"time"
)

func TestFilesystemLayoutMatchesTheTypeScriptBackend(t *testing.T) {
	root := t.TempDir()
	a := &Filesystem{Root: root}
	ref, n, err := a.Put(t.Context(), strings.NewReader("abc"))
	if err != nil || n != 3 {
		t.Fatal(n, err)
	}
	// objects/<first 2 hex>/<next 2 hex>/<sha256>, as @libredi/archive writes it.
	path := filepath.Join(root, "objects", string(ref[:2]), string(ref[2:4]), string(ref))
	if sum := sha256.Sum256([]byte("abc")); string(ref) != hex.EncodeToString(sum[:]) {
		t.Fatalf("reference %s", ref)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o440 {
		t.Fatalf("object at %s: %v, %v", path, info, err)
	}
	if left, _ := os.ReadDir(filepath.Join(root, "tmp")); len(left) != 0 {
		t.Fatalf("temporary files left: %v", left)
	}
	r, err := a.Get(t.Context(), ref)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(r)
	_ = r.Close()
	if err != nil || string(b) != "abc" {
		t.Fatalf("read %q, %v", b, err)
	}
}

func TestFilesystemStoresOnceAndRepairsADamagedCopy(t *testing.T) {
	root := t.TempDir()
	a := &Filesystem{Root: root}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if again, _, err := a.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'")); err != nil || again != ref {
		t.Fatalf("second put: %s, %v", again, err)
	}
	path := a.pathOf(ref)
	if err := os.Chmod(path, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("damaged"), 0o640); err != nil {
		t.Fatal(err)
	}
	r, _ := a.Get(t.Context(), ref)
	if _, err := io.ReadAll(r); !errors.Is(err, ErrCorrupted) {
		t.Fatalf("reading a damaged copy: %v, want ErrCorrupted", err)
	}
	_ = r.Close()
	if _, _, err := a.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'")); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(path); string(b) != "UNH+1+ORDERS'" {
		t.Fatalf("not repaired: %q", b)
	}
}

func TestFilesystemErrors(t *testing.T) {
	a := &Filesystem{Root: t.TempDir(), MaxSize: 4}
	if _, err := a.Get(t.Context(), Ref(strings.Repeat("0", 64))); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing: %v", err)
	}
	if _, err := a.Get(t.Context(), "../../etc/passwd"); err == nil {
		t.Fatal("invalid reference accepted")
	}
	if _, _, err := a.Put(t.Context(), strings.NewReader("12345")); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("too large: %v", err)
	}
	if left, _ := os.ReadDir(filepath.Join(a.Root, "tmp")); len(left) != 0 {
		t.Fatalf("temporary files left: %v", left)
	}
}

// An object is a regular file. Whatever else has its place gives nothing out, keeps nobody waiting,
// and is replaced by the right bytes.
func TestNothingButARegularFileIsAnObject(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	content := strings.Repeat("UNH+1+ORDERS'", 10_000)
	ref, _, err := a.Put(t.Context(), strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	object, elsewhere := a.pathOf(ref), filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(elsewhere, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	for what, place := range map[string]func() error{
		"a link to a file":      func() error { return os.Symlink(elsewhere, object) },
		"a link without an end": func() error { return os.Symlink("/dev/zero", object) },
		"a link to nothing":     func() error { return os.Symlink(elsewhere+".gone", object) },
		"a pipe":                func() error { return syscall.Mkfifo(object, 0o600) },
	} {
		if err := errors.Join(os.Remove(object), place()); err != nil {
			t.Fatal(err)
		}
		if r, err := a.Get(t.Context(), ref); !errors.Is(err, ErrCorrupted) {
			b, _ := io.ReadAll(io.LimitReader(r, 100))
			t.Fatalf("%s: Get gives %d bytes, %v; want ErrCorrupted", what, len(b), err)
		}
		if _, err := a.Stat(t.Context(), ref); !errors.Is(err, ErrCorrupted) {
			t.Fatalf("%s: Stat: %v, want ErrCorrupted", what, err)
		}
		if again, _, err := a.Put(t.Context(), strings.NewReader(content)); err != nil || again != ref {
			t.Fatalf("%s: Put: %v", what, err)
		}
		if info, err := os.Lstat(object); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("%s: still there after a Put: %v, %v", what, info, err)
		}
	}
}

// The folder of objects may be a link to a volume. Once the volume goes, its objects are not missing.
func TestObjectsOfAVolumeThatWentAreNotMissing(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	volume := filepath.Join(t.TempDir(), "volume")
	if err := errors.Join(os.Mkdir(volume, 0o750), os.Symlink(volume, filepath.Join(a.Root, "objects"))); err != nil {
		t.Fatal(err)
	}
	ref, _, err := a.Put(t.Context(), strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	if n, err := a.Stat(t.Context(), ref); err != nil || n != 3 {
		t.Fatalf("an object of the volume: %d, %v", n, err)
	}
	if err := os.Rename(volume, volume+".gone"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Get(t.Context(), ref); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Get once the volume went: %v, want ErrUnavailable", err)
	}
	if _, err := a.Stat(t.Context(), ref); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Stat once the volume went: %v, want ErrUnavailable", err)
	}
}

// An object is dated from the last time it was stored: retention removes the files that nothing refers
// to by their age.
func TestAnObjectIsDatedFromTheLastTimeItWasStored(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	ref, _, err := a.Put(t.Context(), strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-40 * 24 * time.Hour)
	if err := os.Chtimes(a.pathOf(ref), old, old); err != nil {
		t.Fatal(err)
	}
	if _, _, err := a.Put(t.Context(), strings.NewReader("abc")); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(a.pathOf(ref)); err != nil || time.Since(info.ModTime()) > time.Minute {
		t.Fatalf("stored again, and dated %v, %v", info.ModTime(), err)
	}
}

// A file goes through in small pieces, whatever its size: what a Put and a Get allocate does not grow
// with it.
func TestALargeFileIsNeverHeldInMemory(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	allocated := func(size int64) uint64 {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		ref, n, err := a.Put(t.Context(), io.LimitReader(&countingReader{}, size))
		if err != nil || n != size {
			t.Fatalf("stored %d bytes, %v", n, err)
		}
		r, err := a.Get(t.Context(), ref)
		if err != nil {
			t.Fatal(err)
		}
		if n, err := io.Copy(io.Discard, r); err != nil || n != size {
			t.Fatalf("read %d bytes, %v", n, err)
		}
		_ = r.Close()
		runtime.ReadMemStats(&after)
		return after.TotalAlloc - before.TotalAlloc
	}
	allocated(1) // what the first file costs once
	if large := allocated(64 << 20); large > 2<<20 {
		t.Fatalf("a file of 64 MiB allocates %d bytes", large)
	}
}

// A failure to store is the archive's (ErrUnavailable); a failure to read is the source's.
func TestPutTellsTheArchivesFailuresFromTheSources(t *testing.T) {
	file := filepath.Join(t.TempDir(), "not-a-folder")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := (&Filesystem{Root: file}).Put(t.Context(), strings.NewReader("UNB'")); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("an archive that cannot write: %v", err)
	}
	cut := io.MultiReader(strings.NewReader("UNB'"), iotest.ErrReader(errors.New("connection reset")))
	if _, _, err := (&Filesystem{Root: t.TempDir()}).Put(t.Context(), cut); err == nil || errors.Is(err, ErrUnavailable) {
		t.Fatalf("a source that fails: %v", err)
	}
}
