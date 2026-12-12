package archive

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

// ErrUnavailable means the archive could not store a file (a disk full, a folder it cannot
// write): a failure of the archive, not of the file.
var ErrUnavailable = errors.New("archive: unavailable")

// ErrCorrupted means the stored bytes no longer hash to their reference.
var ErrCorrupted = errors.New("archive: stored file is corrupted")

// Filesystem is the archive on a directory shared by every service, with the layout of
// the TypeScript filesystem backend (@libredi/archive), so both read and write the same
// files:
//
//	<root>/objects/<2 hex>/<2 hex>/<sha256>   one file per content, read-only
//	<root>/tmp/<random>.part                  writes in progress
//
// A write goes to a temporary file, hashed as it is written and synced to disk, then is
// published with a hard link, which fails if the object exists: an object is never
// half-written and never replaced, except when the stored copy is damaged and the fresh
// one replaces it. Reads check the hash at the end.
type Filesystem struct {
	Root    string
	MaxSize int64 // largest file accepted by Put; zero means no limit
}

func (f *Filesystem) pathOf(ref Ref) string {
	return filepath.Join(f.Root, "objects", string(ref[:2]), string(ref[2:4]), string(ref))
}

// Put implements Archive.
func (f *Filesystem) Put(ctx context.Context, r io.Reader) (Ref, int64, error) {
	tmpDir := filepath.Join(f.Root, "tmp")
	if err := os.MkdirAll(tmpDir, 0o750); err != nil {
		return "", 0, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	nonce := make([]byte, 16)
	_, _ = rand.Read(nonce)
	temp := filepath.Join(tmpDir, hex.EncodeToString(nonce)+".part")
	file, err := os.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o440)
	if err != nil {
		return "", 0, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	defer func() { _ = os.Remove(temp) }() // the object keeps its own link to the bytes

	h := sha256.New()
	read := &readErr{r: contextReader{ctx, r}}
	src := io.Reader(read)
	if f.MaxSize > 0 {
		src = io.LimitReader(src, f.MaxSize+1)
	}
	size, err := io.Copy(io.MultiWriter(file, h), src)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	switch {
	case err != nil && read.err != nil:
		return "", 0, fmt.Errorf("archive: read: %w", err) // the source's failure
	case err != nil:
		return "", 0, fmt.Errorf("%w: write: %w", ErrUnavailable, err)
	}
	if f.MaxSize > 0 && size > f.MaxSize {
		return "", 0, fmt.Errorf("%w: over %d bytes", ErrTooLarge, f.MaxSize)
	}
	ref := Ref(hex.EncodeToString(h.Sum(nil)))
	target := f.pathOf(ref)
	if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
		return "", 0, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	if err := os.Link(temp, target); err == nil {
		syncDir(filepath.Dir(target))
		return ref, size, nil
	} else if !errors.Is(err, fs.ErrExist) {
		return "", 0, fmt.Errorf("%w: publish: %w", ErrUnavailable, err)
	}
	// Already there: the same bytes, unless the stored copy is damaged, in which case the
	// good copy just written replaces it.
	if existing, err := hashFile(target); err != nil || existing != string(ref) {
		if err := os.Rename(temp, target); err != nil {
			return "", 0, fmt.Errorf("%w: repair: %w", ErrUnavailable, err)
		}
		syncDir(filepath.Dir(target))
	}
	return ref, size, nil
}

// Get implements Archive. The returned reader checks the hash when it reaches the end,
// and fails with ErrCorrupted instead of returning io.EOF if the bytes do not match.
func (f *Filesystem) Get(_ context.Context, ref Ref) (io.ReadCloser, error) {
	if !ref.Valid() {
		return nil, fmt.Errorf("archive: invalid reference %q", ref)
	}
	file, err := os.Open(f.pathOf(ref))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("%w: %s", ErrNotFound, ref)
	}
	if err != nil {
		return nil, err
	}
	return &verifying{file: file, h: sha256.New(), want: string(ref)}, nil
}

type verifying struct {
	file *os.File
	h    hash.Hash
	want string
}

func (v *verifying) Read(p []byte) (int, error) {
	n, err := v.file.Read(p)
	v.h.Write(p[:n])
	if errors.Is(err, io.EOF) && hex.EncodeToString(v.h.Sum(nil)) != v.want {
		return n, fmt.Errorf("%w: %s", ErrCorrupted, v.want)
	}
	return n, err
}

func (v *verifying) Close() error { return v.file.Close() }

func hashFile(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = file.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// syncDir makes a new directory entry durable; best effort, as some file systems cannot.
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}

// Stat returns the size of an object, without reading it.
func (f *Filesystem) Stat(_ context.Context, ref Ref) (int64, error) {
	if !ref.Valid() {
		return 0, fmt.Errorf("archive: invalid reference %q", ref)
	}
	info, err := os.Stat(f.pathOf(ref))
	if errors.Is(err, fs.ErrNotExist) {
		return 0, fmt.Errorf("%w: %s", ErrNotFound, ref)
	}
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// readErr remembers the error of its reader, to tell the source's failures from the archive's.
type readErr struct {
	r   io.Reader
	err error
}

func (r *readErr) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		r.err = err
	}
	return n, err
}
