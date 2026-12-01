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
