package archive

import (
	"errors"
	"io"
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
