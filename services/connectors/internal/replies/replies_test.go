package replies

import (
	"bytes"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
)

type fixed struct {
	net.Conn
	io.Reader
}

func (f fixed) Read(b []byte) (int, error) { return f.Reader.Read(b) }

func TestALongListingEndsWithALine(t *testing.T) {
	const line = "a-file.edi\r\n"
	for name, c := range map[string]struct {
		sent, lines int
		bytes       int64
		given       int
		cut         bool
	}{
		"under both":        {9, 10, 1000, 9, false},
		"as many lines":     {10, 10, 1000, 10, false},
		"one line more":     {11, 10, 1000, 10, true},
		"many lines more":   {500, 10, 1000, 10, true},
		"bytes in a line":   {500, 100, 30, 3, true},
		"bytes of 3 lines":  {500, 100, 36, 3, true},
		"as many bytes":     {3, 100, 36, 3, false},
		"nothing in folder": {0, 10, 1000, 0, false},
	} {
		for _, size := range []int{1, 5, 12, 13, 4096} {
			l := Cut(fixed{Reader: bytes.NewReader([]byte(strings.Repeat(line, c.sent)))}, c.lines, c.bytes)
			var got bytes.Buffer
			if _, err := io.CopyBuffer(struct{ io.Writer }{&got}, struct{ io.Reader }{l}, make([]byte, size)); err != nil {
				t.Errorf("%s, %d bytes at once: %v", name, size, err)
			}
			if got.String() != strings.Repeat(line, c.given) || l.Cut() != c.cut {
				t.Errorf("%s, %d bytes at once: %d lines, cut %v; want %d, %v", name, size, strings.Count(got.String(), "\n"), l.Cut(), c.given, c.cut)
			}
		}
	}
}

func TestAConnectionSaysOnceThatThereIsEnough(t *testing.T) {
	c := Limit(fixed{Reader: bytes.NewReader(make([]byte, 100))}, 10)
	times := 0
	c.AllowUntil(10, 20, func() { times++ })
	for i, want := range []int{0, 1, 1, 1} { // 5 bytes each: 10 are not more than 10
		if i == 0 {
			_, _ = io.ReadFull(c, make([]byte, 5))
		}
		if _, err := io.ReadFull(c, make([]byte, 5)); i < 3 && err != nil || times != want {
			t.Fatalf("after %d bytes: told %d times, %v; want %d", 10+5*i, times, err, want)
		}
	}
	d := Limit(fixed{Reader: bytes.NewReader(make([]byte, 100))}, 10)
	d.AllowUntil(10, 20, func() { t.Error("told of a listing that was over") })
	d.Allow(Unlimited)
	_, _ = io.ReadFull(d, make([]byte, 50))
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
