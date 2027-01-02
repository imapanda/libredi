package replies

import (
	"bytes"
	"errors"
	"io"
	"net"
	"testing"
)

type fixed struct {
	net.Conn
	io.Reader
}

func (f fixed) Read(b []byte) (int, error) { return f.Reader.Read(b) }

func TestALongListingStopsAtItsLines(t *testing.T) {
	c := Lines(fixed{Reader: bytes.NewReader(bytes.Repeat([]byte("a\n"), 20))}, 10)
	if _, err := io.ReadFull(c, make([]byte, 20)); err != nil {
		t.Fatalf("10 lines of 10: %v", err)
	}
	for range 2 {
		if _, err := c.Read(make([]byte, 2)); !errors.Is(err, ErrTooLong) {
			t.Fatalf("one line over: %v, want %v for good", err, ErrTooLong)
		}
	}
}

func TestAConnectionReadsNoMoreThanAllowed(t *testing.T) {
	c := Limit(fixed{Reader: bytes.NewReader(make([]byte, 100))}, 10)
	read := func(n int) error {
		_, err := io.ReadFull(c, make([]byte, n))
		return err
	}
	if err := read(10); err != nil || c.Exceeded() {
		t.Fatalf("10 bytes of 10: %v", err)
	}
	c.Allow(20) // another reply
	if err := read(20); err != nil || c.Exceeded() {
		t.Fatalf("20 bytes of 20: %v", err)
	}
	if err := read(1); !errors.Is(err, ErrTooLong) || !c.Exceeded() {
		t.Fatalf("one byte over: %v, want %v", err, ErrTooLong)
	}
	c.Allow(Unlimited)
	if err := read(1); !errors.Is(err, ErrTooLong) {
		t.Fatalf("after going over: %v, want %v for good", err, ErrTooLong)
	}
}
