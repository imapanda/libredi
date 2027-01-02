package archive

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"testing/iotest"
)

// content is the bytes of a vector of contracts/archive: text, base64, or a pattern repeated and cut.
type content struct {
	UTF8   *string `json:"utf8"`
	Base64 []byte  `json:"base64"`
	Repeat []byte  `json:"repeat"`
	Size   int     `json:"size"`
}

func (c content) bytes(t *testing.T) []byte {
	t.Helper()
	var b []byte
	switch {
	case c.UTF8 != nil:
		b = []byte(*c.UTF8)
	case len(c.Base64) > 0:
		b = c.Base64
	case len(c.Repeat) > 0:
		b = bytes.Repeat(c.Repeat, c.Size/len(c.Repeat)+1)[:c.Size]
	}
	if len(b) != c.Size {
		t.Fatalf("a vector of %d bytes says it has %d", len(b), c.Size)
	}
	return b
}

type object struct {
	content
	Name   string `json:"name"`
	SHA256 Ref    `json:"sha256"`
	Path   string `json:"path"`
}

type vectors struct {
	Objects []object `json:"objects"`
	Damaged []struct {
		content
		Name string `json:"name"`
		Of   Ref    `json:"of"`
	} `json:"damaged"`
	InvalidAddresses []Ref `json:"invalidAddresses"`
}

// readVectors reads contracts/archive/vectors.json, which the TypeScript implementation
// (packages/archive) is checked against too: CI checks out the whole repository.
func readVectors(t *testing.T) vectors {
	t.Helper()
	b, err := os.ReadFile("../../../../contracts/archive/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Objects) == 0 || len(v.Damaged) == 0 || len(v.InvalidAddresses) == 0 {
		t.Fatal("no vectors")
	}
	return v
}

// lay puts a file where an archive has an object, without the archive.
func lay(t *testing.T, root, at string, b []byte) {
	t.Helper()
	target := filepath.Join(root, filepath.FromSlash(at))
	if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(target)
	if err := os.WriteFile(target, b, 0o440); err != nil {
		t.Fatal(err)
	}
}

func TestVectorsAreStoredWhereTheContractSays(t *testing.T) {
	root := t.TempDir()
	a := &Filesystem{Root: root}
	var want, got []string
	for _, o := range readVectors(t).Objects {
		b := o.bytes(t)
		ref, size, err := a.Put(t.Context(), iotest.HalfReader(bytes.NewReader(b)))
		if err != nil || ref != o.SHA256 || size != int64(len(b)) {
			t.Fatalf("%s: stored as %s, %d bytes, %v", o.Name, ref, size, err)
		}
		stored, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(o.Path)))
		if err != nil || !bytes.Equal(stored, b) {
			t.Fatalf("%s: %d bytes at %s, %v", o.Name, len(stored), o.Path, err)
		}
		want = append(want, o.Path)
	}
	err := filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		if info, err := e.Info(); err != nil || info.Mode() != 0o440 {
			t.Errorf("%s has mode %v, want 0440 (%v)", p, info.Mode(), err)
		}
		rel, err := filepath.Rel(root, p)
		got = append(got, filepath.ToSlash(rel))
		return err
	})
	slices.Sort(want)
	slices.Sort(got)
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("the archive holds %v, want %v (%v)", got, want, err)
	}
}

func TestVectorsLaidByAnotherServiceAreRead(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	for _, o := range readVectors(t).Objects {
		want := o.bytes(t)
		lay(t, a.Root, o.Path, want)
		r, err := a.Get(t.Context(), o.SHA256)
		if err != nil {
			t.Fatalf("%s: %v", o.Name, err)
		}
		// Each way a caller may read: by whole buffers, then a byte at a time for a small one.
		got, err := io.ReadAll(r)
		_ = r.Close()
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: read %d bytes, %v", o.Name, len(got), err)
		}
		if size, err := a.Stat(t.Context(), o.SHA256); err != nil || size != int64(o.Size) {
			t.Fatalf("%s: Stat = %d, %v", o.Name, size, err)
		}
		if len(want) > 1000 {
			continue
		}
		r, _ = a.Get(t.Context(), o.SHA256)
		if err := iotest.TestReader(r, want); err != nil {
			t.Fatalf("%s: %v", o.Name, err)
		}
		_ = r.Close()
	}
}

func TestVectorsDamagedAreRefusedThenRepaired(t *testing.T) {
	v := readVectors(t)
	for _, d := range v.Damaged {
		t.Run(d.Name, func(t *testing.T) {
			at := slices.IndexFunc(v.Objects, func(o object) bool { return o.SHA256 == d.Of })
			right, stored := v.Objects[at].bytes(t), d.bytes(t)
			a := &Filesystem{Root: t.TempDir()}
			lay(t, a.Root, v.Objects[at].Path, stored)
			for _, read := range []func(io.Reader) io.Reader{
				func(r io.Reader) io.Reader { return r },
				iotest.OneByteReader,
			} {
				if len(stored) > 1000 {
					read = iotest.HalfReader
				}
				r, err := a.Get(t.Context(), d.Of)
				if err != nil {
					t.Fatal(err)
				}
				got, err := io.ReadAll(read(r))
				if !errors.Is(err, ErrCorrupted) {
					t.Fatalf("read %d bytes, %v, want ErrCorrupted", len(got), err)
				}
				if len(stored) > 0 && len(got) >= len(stored) {
					t.Fatalf("every byte of a damaged object was given out (%d)", len(got))
				}
				if n, again := r.Read(make([]byte, 8)); n != 0 || !errors.Is(again, ErrCorrupted) {
					t.Fatalf("read after the error: %d, %v", n, again)
				}
				_ = r.Close()
			}
			if _, _, err := a.Put(t.Context(), bytes.NewReader(right)); err != nil {
				t.Fatal(err)
			}
			if b, _ := os.ReadFile(filepath.Join(a.Root, filepath.FromSlash(v.Objects[at].Path))); !bytes.Equal(b, right) {
				t.Fatalf("not repaired: %d bytes", len(b))
			}
		})
	}
}

func TestVectorsOfInvalidAddresses(t *testing.T) {
	a := &Filesystem{Root: t.TempDir()}
	for _, ref := range readVectors(t).InvalidAddresses {
		if ref.Valid() {
			t.Errorf("%q is valid", ref)
		}
		if _, err := a.Get(t.Context(), ref); !errors.Is(err, ErrInvalidRef) {
			t.Errorf("Get(%q): %v", ref, err)
		}
		if _, err := a.Stat(t.Context(), ref); !errors.Is(err, ErrInvalidRef) {
			t.Errorf("Stat(%q): %v", ref, err)
		}
	}
	if made, _ := os.ReadDir(a.Root); len(made) != 0 {
		t.Errorf("an invalid address made %v", made)
	}
}
