// Package replies bounds how much a server may answer. What a client library reads of a reply, a
// banner or a listing, it holds whole, and the protocols set no limit: a connection made with
// Limit does, so that the memory a server can make the connectors use is the connectors' choice.
// The bytes of a file are not held, and have their own limit (archive.AtMost).
package replies

import (
	"bytes"
	"io"
	"math"
	"net"
	"sync/atomic"
)

const (
	// Reply is the most a server may send to answer a command, or to greet: replies are a few
	// hundred bytes.
	Reply = 1 << 20
	// Listing is the most that is read of a folder's listing: about 25 000 files over SFTP, where
	// each takes some 160 bytes, and more over FTP. A longer one is cut there, and the connection
	// goes on: it may bring twice as much (ListingHard) before it is closed.
	Listing     = 4 << 20
	ListingHard = 2 * Listing
	// Entries is the most files and folders of one listing. An entry costs the connectors a few
	// hundred bytes, whatever it costs the server: a listing of very short ones would be held in
	// many times its size.
	Entries = 50_000
	// Unlimited is for the content of files.
	Unlimited = math.MaxInt64
)

// ErrTooLong means the server sent more than it may: its connection reads nothing more.
var ErrTooLong error = tooLong{}

type tooLong struct{}

func (tooLong) Error() string { return "the server's answer is longer than it may be" }

// Code is the errorCode of the logs (obs.Coder), and the code of a connection test's step.
func (tooLong) Code() string { return Code }

// Code is the code of ErrTooLong.
const Code = "ANSWER_TOO_LONG"

// Conn is a connection whose reads fail with ErrTooLong once the server sent more than allowed.
type Conn struct {
	net.Conn
	left atomic.Int64
	over atomic.Bool
	mark atomic.Pointer[mark]
}

// mark is what to do once left is under a number.
type mark struct {
	left  int64
	reach func()
}

// Limit returns conn, which may send n bytes, until Allow says otherwise.
func Limit(conn net.Conn, n int64) *Conn {
	c := &Conn{Conn: conn}
	c.left.Store(n)
	return c
}

// Allow lets the server send n more bytes from now on, whatever it sent before. A connection that
// went over its limit stays closed to reads.
func (c *Conn) Allow(n int64) {
	c.mark.Store(nil)
	c.left.Store(n)
}

// AllowUntil is Allow(n), and calls reach once the server has sent more than soft bytes of them: to ask
// it for no more, on a connection that goes on.
func (c *Conn) AllowUntil(soft, n int64, reach func()) {
	c.Allow(n)
	c.mark.Store(&mark{n - soft, reach})
}

// Exceeded reports whether the server went over its limit: the libraries do not all keep the
// error of the connection in theirs.
func (c *Conn) Exceeded() bool { return c.over.Load() }

// Read implements net.Conn.
func (c *Conn) Read(b []byte) (int, error) {
	if c.over.Load() {
		return 0, ErrTooLong
	}
	n, err := c.Conn.Read(b)
	left := c.left.Add(-int64(n))
	if left < 0 {
		c.over.Store(true)
		return 0, ErrTooLong
	}
	if m := c.mark.Load(); m != nil && left < m.left && c.mark.CompareAndSwap(m, nil) {
		m.reach()
	}
	return n, err
}

// Lines is a connection that ends after so many lines, or after the line that goes over so many bytes:
// for a listing in text, where it is what the client library reads, above TLS.
type Lines struct {
	net.Conn
	lines int
	bytes int64
	full  bool // it gave all it may
	cut   atomic.Bool
}

// Cut returns conn, of which lines and bytes are read.
func Cut(conn net.Conn, lines int, bytes int64) *Lines {
	return &Lines{Conn: conn, lines: lines, bytes: bytes}
}

// Cut reports whether the server had more to say.
func (l *Lines) Cut() bool { return l.cut.Load() }

// Read implements net.Conn. It gives whole lines only, as far as the library can tell: the end of the
// listing is the end of a line.
func (l *Lines) Read(b []byte) (int, error) {
	if l.cut.Load() {
		return 0, io.EOF
	}
	n, err := l.Conn.Read(b)
	if l.full && n > 0 {
		l.cut.Store(true)
		return 0, io.EOF
	}
	for end := 0; ; {
		i := bytes.IndexByte(b[end:n], '\n')
		if i < 0 {
			l.bytes -= int64(n - end)
			return n, err
		}
		end += i + 1
		l.bytes -= int64(i + 1)
		if l.lines--; l.lines > 0 && l.bytes > 0 {
			continue
		}
		l.full = true
		if end < n {
			l.cut.Store(true)
			return end, nil
		}
		return n, err
	}
}
