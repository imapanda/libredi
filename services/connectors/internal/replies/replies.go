// Package replies bounds how much a server may answer. What a client library reads of a reply, a
// banner or a listing, it holds whole, and the protocols set no limit: a connection made with
// Limit does, so that the memory a server can make the connectors use is the connectors' choice.
// The bytes of a file are not held, and have their own limit (archive.AtMost).
package replies

import (
	"errors"
	"math"
	"net"
	"sync/atomic"
)

const (
	// Reply is the most a server may send to answer a command, or to greet: replies are a few
	// hundred bytes.
	Reply = 1 << 20
	// Listing is the most a server may send to list a folder: about 50 000 files over SFTP, where
	// each takes some 160 bytes, and more over FTP.
	Listing = 8 << 20
	// Unlimited is for the content of files.
	Unlimited = math.MaxInt64
)

// ErrTooLong means the server sent more than it may: its connection reads nothing more.
var ErrTooLong = errors.New("the server's answer is longer than it may be")

// Conn is a connection whose reads fail with ErrTooLong once the server sent more than allowed.
type Conn struct {
	net.Conn
	left atomic.Int64
	over atomic.Bool
}

// Limit returns conn, which may send n bytes, until Allow says otherwise.
func Limit(conn net.Conn, n int64) *Conn {
	c := &Conn{Conn: conn}
	c.left.Store(n)
	return c
}

// Allow lets the server send n more bytes from now on, whatever it sent before. A connection that
// went over its limit stays closed to reads.
func (c *Conn) Allow(n int64) { c.left.Store(n) }

// Exceeded reports whether the server went over its limit: the libraries do not all keep the
// error of the connection in theirs.
func (c *Conn) Exceeded() bool { return c.over.Load() }

// Read implements net.Conn.
func (c *Conn) Read(b []byte) (int, error) {
	if c.over.Load() {
		return 0, ErrTooLong
	}
	n, err := c.Conn.Read(b)
	if c.left.Add(-int64(n)) < 0 {
		c.over.Store(true)
		return 0, ErrTooLong
	}
	return n, err
}
