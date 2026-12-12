package archive

import (
	"errors"
	"io"
	"math"
	"path/filepath"
	"strings"
	"testing"
)

func TestMemoryStoresOnceBySHA256(t *testing.T) {
	m := &Memory{MaxSize: 16}
	ref, n, err := m.Put(t.Context(), strings.NewReader("abc"))
	if err != nil || n != 3 || ref != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" || !ref.Valid() {
		t.Fatalf("got %s, %d, %v", ref, n, err)
	}
	if again, _, _ := m.Put(t.Context(), strings.NewReader("abc")); again != ref || m.Len() != 1 {
		t.Fatal("same content stored twice")
	}
	r, err := m.Get(t.Context(), ref)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(r); string(b) != "abc" {
		t.Fatalf("got %q", b)
	}
	if _, _, err := m.Put(t.Context(), strings.NewReader(strings.Repeat("x", 17))); !errors.Is(err, ErrTooLarge) {
		t.Fatal("file over MaxSize accepted")
	}
	if Ref("ABC").Valid() {
		t.Fatal("bad reference accepted")
	}
}

func TestAtMostStopsAStreamOverItsLimit(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	if _, size, err := a.Put(t.Context(), AtMost(strings.NewReader("12345"), 5)); err != nil || size != 5 {
		t.Fatalf("a file of the limit: %d, %v", size, err)
	}
	var read countingReader
	_, _, err := a.Put(t.Context(), AtMost(&read, 1<<20)) // an endless stream
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("an endless stream: %v, want ErrTooLarge", err)
	}
	if read.n > 1<<20+64<<10 {
		t.Fatalf("read %d bytes of an endless stream with a limit of 1 MiB", read.n)
	}
	objects, _ := filepath.Glob(filepath.Join(a.Root, "objects", "*", "*", "*"))
	if len(objects) != 1 {
		t.Fatalf("the archive holds %d objects, want the one of the limit only", len(objects))
	}
	if parts, _ := filepath.Glob(filepath.Join(a.Root, "tmp", "*")); len(parts) != 0 {
		t.Fatalf("parts left behind: %v", parts)
	}
}

// countingReader is an endless stream of zeros that counts what was read of it.
type countingReader struct{ n int64 }

func (c *countingReader) Read(p []byte) (int, error) {
	clear(p)
	c.n += int64(len(p))
	return len(p), nil
}

// A size a hostile server lists can be negative, or the largest there is.
func TestAtMostTakesAnyLimit(t *testing.T) {
	if n, err := io.Copy(io.Discard, AtMost(strings.NewReader("x"), -5)); !errors.Is(err, ErrTooLarge) || n > 1 {
		t.Fatalf("a negative limit: %d, %v; want nothing taken", n, err)
	}
	if n, err := io.Copy(io.Discard, AtMost(strings.NewReader("abc"), math.MaxInt64)); err != nil || n != 3 {
		t.Fatalf("the largest limit: %d, %v", n, err)
	}
	if n, err := io.Copy(io.Discard, AtMost(strings.NewReader(""), 0)); err != nil || n != 0 {
		t.Fatalf("an empty file at a limit of 0: %d, %v", n, err)
	}
}
