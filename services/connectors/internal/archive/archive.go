// Package archive defines the content-addressed archive the connectors write received
// files to. Files are stored once, by SHA-256, and jobs carry the reference, never the bytes
// (ADR 10, claim-check pattern).
package archive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"sync"
)

// Ref is the lowercase hexadecimal SHA-256 of a file's content, as job payloads carry it
// (the archiveSha256 property).
type Ref string

// ErrNotFound means the archive holds no file with that reference.
var ErrNotFound = errors.New("archive: not found")

// ErrTooLarge means the file is over the archive's size limit: storing it again will fail
// again. Other Put errors may be transient (disk full, backend unreachable).
var ErrTooLarge = errors.New("archive: file too large")

// Archive stores files by content. Put is idempotent: storing the same bytes twice returns
// the same reference and keeps one copy.
type Archive interface {
	Put(ctx context.Context, r io.Reader) (Ref, int64, error)
	Get(ctx context.Context, ref Ref) (io.ReadCloser, error)
}

// Valid reports whether ref has the shape of a SHA-256 reference.
func (ref Ref) Valid() bool {
	if len(ref) != sha256.Size*2 {
		return false
	}
	for _, c := range []byte(ref) {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// Memory is an Archive held in memory, with a size limit per file. It backs tests and
// single-process trials; the service uses the shared archive once it exists.
type Memory struct {
	// MaxSize caps one file, in bytes; zero means 64 MiB.
	MaxSize int64

	mu    sync.RWMutex
	files map[Ref][]byte
}

// Put reads r to the end, then stores its bytes under their SHA-256.
func (m *Memory) Put(ctx context.Context, r io.Reader) (Ref, int64, error) {
	limit := m.MaxSize
	if limit <= 0 {
		limit = 64 << 20
	}
	var buf bytes.Buffer
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(&buf, hash), io.LimitReader(contextReader{ctx, r}, limit+1))
	if err != nil {
		return "", 0, fmt.Errorf("archive: read: %w", err)
	}
	if n > limit {
		return "", 0, fmt.Errorf("%w: over %d bytes", ErrTooLarge, limit)
	}
	ref := Ref(hex.EncodeToString(hash.Sum(nil)))
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.files == nil {
		m.files = make(map[Ref][]byte)
	}
	if _, ok := m.files[ref]; !ok {
		m.files[ref] = buf.Bytes()
	}
	return ref, n, nil
}

// Get returns the bytes stored under ref.
func (m *Memory) Get(_ context.Context, ref Ref) (io.ReadCloser, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	data, ok := m.files[ref]
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrNotFound, ref)
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

// Len returns the number of distinct files stored.
func (m *Memory) Len() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.files)
}

// contextReader stops a long copy as soon as ctx is cancelled.
type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c contextReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

// Limit is a, with Put through AtMost(max): what a source endpoint archives is never larger than
// the endpoint allows, whatever the archive's own limit.
func Limit(a Archive, limit int64) Archive { return limited{a, limit} }

type limited struct {
	Archive
	max int64
}

func (l limited) Put(ctx context.Context, r io.Reader) (Ref, int64, error) {
	return l.Archive.Put(ctx, AtMost(r, l.max))
}

// AtMost reads r and fails with ErrTooLarge once r has more than limit bytes, after reading at
// most limit+1 of them. A Put through it stores nothing larger, whatever the archive's own limit,
// and does not read an endless stream to its end: a file over the limit of its endpoint, or a
// server that sends more than it listed, costs at most max+1 bytes of disk, then nothing.
// A negative limit is 0 (a size a hostile server listed, for example).
func AtMost(r io.Reader, limit int64) io.Reader { return &atMost{r: r, left: max(limit, 0)} }

type atMost struct {
	r    io.Reader
	left int64 // bytes that may still come; -1 once one more came
}

func (a *atMost) Read(p []byte) (int, error) {
	if a.left < 0 {
		return 0, fmt.Errorf("%w: over the limit", ErrTooLarge)
	}
	if a.left < math.MaxInt64 && int64(len(p)) > a.left+1 {
		p = p[:a.left+1]
	}
	n, err := a.r.Read(p)
	a.left -= int64(n)
	if a.left < 0 {
		return n, fmt.Errorf("%w: over the limit", ErrTooLarge)
	}
	return n, err
}

// Exactly reads r and fails unless it has exactly size bytes: with ErrTooLarge as soon as it
// has more, with io.ErrUnexpectedEOF when it ends before. A Put through it stores a file of the
// size a server listed, or nothing: neither an endless stream nor a cut transfer leaves an object.
func Exactly(r io.Reader, size int64) io.Reader {
	return &exactly{r: AtMost(r, size), left: max(size, 0)}
}

type exactly struct {
	r    io.Reader
	left int64
}

func (e *exactly) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	e.left -= int64(n)
	if errors.Is(err, io.EOF) && e.left > 0 {
		return n, io.ErrUnexpectedEOF
	}
	return n, err
}

// SizeOf returns the size of an object of a, when a can tell it without reading it.
func SizeOf(ctx context.Context, a Archive, ref Ref) (int64, bool) {
	if s, ok := a.(interface {
		Stat(context.Context, Ref) (int64, error)
	}); ok {
		if n, err := s.Stat(ctx, ref); err == nil {
			return n, true
		}
	}
	return 0, false
}
