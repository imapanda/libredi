// Package remote moves files to and from partner servers over SFTP and FTP(S).
//
// A Pusher uploads one archived file with retries, under a unique temporary name renamed
// at the end, so a partner never reads a half-written file. A Poller downloads the files
// of a remote directory into the archive under a lease, so that among N replicas only one
// polls a given endpoint at a time, and only removes a remote file once its bytes are
// archived, complete and delivered.
package remote

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/textproto"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Entry describes one remote file.
type Entry struct {
	Name    string
	Size    int64
	ModTime time.Time
	Dir     bool
}

// Session is an open connection to a remote server. Paths use forward slashes. Stat,
// Open and Remove return an error wrapping fs.ErrNotExist when the path does not exist.
//
// The Close of a reader returned by Open reports whether the transfer was complete: a
// reader may end with io.EOF on a cut connection, and only Close tells (FTP 226 or 426).
type Session interface {
	// List gives the entries of a folder. With replies.ErrTooLong, it gives the first ones of a listing
	// longer than the connectors read, unless there are none, and the session goes on.
	List(dir string) ([]Entry, error)
	Stat(p string) (Entry, error)
	Open(p string) (io.ReadCloser, error)
	// Create creates a new file, failing if it exists where the protocol allows it (SFTP).
	Create(p string) (io.WriteCloser, error)
	Rename(from, to string) error
	Remove(p string) error
	// Close ends the session at once, interrupting any transfer. Safe to call twice and
	// from another goroutine.
	Close() error
}

// Dialer opens a Session. The session ends with ctx: callers close it when ctx is done,
// which also interrupts a transfer in progress.
type Dialer func(ctx context.Context) (Session, error)

// open dials and arranges for the session to close when ctx is done. The returned
// function closes the session.
func open(ctx context.Context, dial Dialer) (Session, func(), error) {
	s, err := dial(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("connect: %w", classify(err))
	}
	stop := context.AfterFunc(ctx, func() { _ = s.Close() })
	return s, func() {
		stop()
		_ = s.Close()
	}, nil
}

// ErrHostKey means the server's host key is not the expected one.
var ErrHostKey = errors.New("host key mismatch")

// ErrAuthentication means the server refused the login.
var ErrAuthentication = errors.New("the server refused the login")

// classify marks as permanent the errors a retry cannot fix and that could do harm if
// repeated: a wrong password retried five times may lock the account at the partner.
func classify(err error) error {
	// The files of the archive are not the server's: its volume that is not mounted is not a folder that
	// the partner lacks.
	if err == nil || retry.IsPermanent(err) || errors.Is(err, archive.ErrUnavailable) {
		return err
	}
	if errors.Is(err, archive.ErrUnavailable) {
		return err // ours, not the partner's: a folder or a right that is missing here may come back
	}
	var sshAuth *ssh.ServerAuthError
	var status *sftp.StatusError
	var ftpErr *textproto.Error
	switch {
	case errors.As(err, &sshAuth), strings.Contains(err.Error(), "ssh: unable to authenticate"),
		strings.Contains(err.Error(), "Too many authentication failures"), // OpenSSH at MaxAuthTries, which hangs up
		errors.As(err, &ftpErr) && ftpErr.Code == 530:
		return retry.Permanent(fmt.Errorf("%w: %w", ErrAuthentication, err))
	case errors.Is(err, ErrHostKey), errors.Is(err, fs.ErrNotExist), errors.Is(err, fs.ErrPermission):
		return retry.Permanent(err)
	case errors.As(err, &status) && (status.FxCode() == sftp.ErrSSHFxNoSuchFile || status.FxCode() == sftp.ErrSSHFxPermissionDenied):
		return retry.Permanent(err)
	case errors.As(err, &ftpErr) && ftpErr.Code == 550:
		return retry.Permanent(err)
	}
	return err
}

// answered says whether an error is what the server answered to a request, rather than a connection lost.
func answered(err error) bool {
	var status *sftp.StatusError
	var ftpErr *textproto.Error
	return errors.As(err, &status) || errors.As(err, &ftpErr) && ftpErr.Code != 421 // it closes the connection
}

// checkName accepts a plain file name: no directory part, no control character.
func checkName(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("invalid file name %q", name)
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("invalid file name %q", name)
		}
	}
	return nil
}

func nonce() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// remoteSHA256 reads a remote file and returns its SHA-256 and size. A transfer that
// does not end cleanly (the reader's Close fails) is an error.
func remoteSHA256(s Session, p string) (string, int64, error) {
	r, err := s.Open(p)
	if err != nil {
		return "", 0, err
	}
	h := sha256.New()
	n, err := io.Copy(h, r)
	if closeErr := r.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// idleConn bounds every read and write: a peer that stops answering (a half-open
// connection) makes the next read or write fail after idle, instead of blocking forever. The
// connection is closed then: an answer that came late would be read as that of the next command.
// Until, when set, is an absolute deadline that also applies (the handshake). What the server
// may send is bounded too, by what the session is doing: see replies.Conn.Allow.
type idleConn struct {
	*replies.Conn
	idle  time.Duration
	until atomic.Int64 // Unix nanoseconds; 0 means none
}

func (c *idleConn) deadline() time.Time {
	d := time.Now().Add(c.idle)
	if u := c.until.Load(); u != 0 && time.Unix(0, u).Before(d) {
		return time.Unix(0, u)
	}
	return d
}

func (c *idleConn) Read(b []byte) (int, error) {
	_ = c.SetReadDeadline(c.deadline())
	return c.closeLate(c.Conn.Read(b))
}

func (c *idleConn) Write(b []byte) (int, error) {
	_ = c.SetWriteDeadline(c.deadline())
	return c.closeLate(c.Conn.Write(b))
}

func (c *idleConn) closeLate(n int, err error) (int, error) {
	if errors.Is(err, os.ErrDeadlineExceeded) {
		_ = c.Conn.Close()
	}
	return n, err
}

// dialPeer opens another connection to the host of conn.
func dialPeer(ctx context.Context, conn net.Conn, address string, timeout time.Duration) (*idleConn, error) {
	_, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	data, err := egress.DialPeer(ctx, conn.RemoteAddr(), port, timeout)
	if err != nil {
		return nil, err
	}
	return &idleConn{Conn: replies.Limit(data, replies.Unlimited), idle: timeout}, nil
}

func dialIdle(ctx context.Context, addr string, timeout time.Duration) (*idleConn, error) {
	conn, err := egress.Dial(ctx, "tcp", addr, timeout) // refuses internal addresses once the policy is set
	if err != nil {
		return nil, err
	}
	return &idleConn{Conn: replies.Limit(conn, replies.Unlimited), idle: timeout}, nil
}
