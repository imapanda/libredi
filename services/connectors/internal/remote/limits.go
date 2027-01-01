package remote

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"sync"
)

// What one poll reads of a partner's server at most, besides the files themselves: the listing of
// the polled folder is held in memory, so it has a bound, in entries and in bytes.
const (
	// MaxListedFiles is how many entries a folder may have: beyond, no file of it is taken. Far
	// more than a folder whose files are taken away ever holds.
	MaxListedFiles = 100_000
	// maxListingBytes is the size of a listing as the server sends it: room for MaxListedFiles
	// names of 200 characters over SFTP, which sends each name twice, some 500 bytes in all.
	maxListingBytes = 64 << 20
	// maxAnswerBytes is the size of an FTP server's answer to one command.
	maxAnswerBytes = 1 << 20
)

// limitError is a bound passed by a partner's server, with its stable code for the logs.
type limitError struct{ code, text string }

func (e *limitError) Error() string { return e.text }

// Code is the errorCode of the logs (obs.Coder).
func (e *limitError) Code() string { return e.code }

var (
	// ErrListingTooLarge is a folder with more entries than a poll reads, or a listing that goes on.
	ErrListingTooLarge error = &limitError{"LISTING_TOO_LARGE",
		fmt.Sprintf("the folder has more than %d entries, or its listing more than %d MiB: archive or remove the files that stay there",
			MaxListedFiles, maxListingBytes>>20)}
	errTooManyAnswers error = &limitError{"ANSWER_TOO_LARGE",
		fmt.Sprintf("the server answered a command with more than %d MiB", maxAnswerBytes>>20)}
)

// listingBound counts what comes in of a listing.
type listingBound struct {
	mu      sync.Mutex
	on      bool
	entries int64
	bytes   int64
}

// start counts from zero what comes from now on.
func (b *listingBound) start() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.on, b.entries, b.bytes = true, 0, 0
}

// stop stops counting, and reports whether the listing passed a bound.
func (b *listingBound) stop() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.on = false
	return b.passed()
}

func (b *listingBound) passed() bool { return b.entries > MaxListedFiles || b.bytes > maxListingBytes }

// add counts entries and bytes, and reports whether the listing being read passed a bound.
func (b *listingBound) add(entries, n int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.on {
		return false
	}
	b.entries += entries
	b.bytes += n
	return b.passed()
}

// packetName is SSH_FXP_NAME, the answer to SSH_FXP_READDIR.
const packetName = 104

// listingPackets is the output of an SFTP server, read as its client reads it: it counts the
// entries of the answers to a listing, and fails once they pass the bound. The client keeps every
// entry until the end of the folder, and gives no way to stop before.
type listingPackets struct {
	io.Reader
	bound *listingBound
	head  []byte // of the packet being read: its length (4), type (1), request (4) and count (4)
	left  int64  // bytes of it still to come, after its length
}

func (r *listingPackets) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if r.bound.add(r.entries(p[:n]), int64(n)) {
		return 0, ErrListingTooLarge
	}
	return n, err
}

// entries follows the packets in b, the next bytes of the stream, and returns how many entries
// those of a listing say they hold.
func (r *listingPackets) entries(b []byte) int64 {
	var entries int64
	for len(b) > 0 {
		if len(r.head) < 4 {
			n := min(4-len(r.head), len(b))
			r.head, b = append(r.head, b[:n]...), b[n:]
			if len(r.head) == 4 {
				r.left = int64(binary.BigEndian.Uint32(r.head))
			}
		} else {
			n := int(min(r.left, int64(len(b))))
			if missing := 13 - len(r.head); missing > 0 {
				r.head = append(r.head, b[:min(missing, n)]...)
				if len(r.head) == 13 && r.head[4] == packetName {
					entries += int64(binary.BigEndian.Uint32(r.head[9:]))
				}
			}
			r.left, b = r.left-int64(n), b[n:]
		}
		if len(r.head) >= 4 && r.left == 0 {
			r.head = r.head[:0]
		}
	}
	return entries
}

// listingConn is the data connection of an FTP listing: one entry a line.
type listingConn struct {
	net.Conn
	bound *listingBound
}

func (c listingConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if c.bound.add(int64(bytes.Count(p[:n], []byte{'\n'})), int64(n)) {
		_ = c.Close() // the server stops sending, and answers on the control connection
		return 0, ErrListingTooLarge
	}
	return n, err
}

// controlConn is the control connection of an FTP session: what the server answers to one
// command, or sends before the first, is bounded.
type controlConn struct {
	net.Conn
	mu       sync.Mutex
	answered int64 // bytes read since the last command
}

func (c *controlConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	c.answered = 0
	c.mu.Unlock()
	return c.Conn.Write(p)
}

func (c *controlConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.mu.Lock()
	c.answered += int64(n)
	over := c.answered > maxAnswerBytes
	c.mu.Unlock()
	if over {
		_ = c.Close()
		return 0, errTooManyAnswers
	}
	return n, err
}
