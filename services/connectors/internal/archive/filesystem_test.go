package archive

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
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
	if _, _, err := a.Put(t.Context(), strings.NewReader("1234")); err != nil {
		t.Fatal(err)
	}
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
