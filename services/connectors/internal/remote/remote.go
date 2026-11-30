// Package remote moves files to and from partner servers over SFTP and FTP(S).
//
// A Pusher uploads one archived file with retries, under a temporary name renamed at the
// end, so a partner never reads a half-written file and a retried upload never duplicates.
// A Poller downloads the files of a remote directory into the archive under a lease, so
// that among N replicas only one polls a given endpoint at a time.
package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"strings"
	"time"
)

// Entry describes one remote file.
type Entry struct {
	Name    string
	Size    int64
	ModTime time.Time
	Dir     bool
}

// Session is an open connection to a remote server. Paths use forward slashes. Stat
// returns an error wrapping fs.ErrNotExist when the path does not exist.
type Session interface {
	List(dir string) ([]Entry, error)
	Stat(p string) (Entry, error)
	Open(p string) (io.ReadCloser, error)
	Create(p string) (io.WriteCloser, error)
	Rename(from, to string) error
	Remove(p string) error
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
		return nil, nil, fmt.Errorf("connect: %w", err)
	}
	stop := context.AfterFunc(ctx, func() { _ = s.Close() })
	return s, func() {
		if stop() {
			_ = s.Close()
		}
	}, nil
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

// remoteSHA256 reads a remote file and returns its SHA-256 and size.
func remoteSHA256(s Session, p string) (string, int64, error) {
	r, err := s.Open(p)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = r.Close() }()
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}
