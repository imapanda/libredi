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
	"path/filepath"
	"sync"
)

// ErrUnavailable means the archive could not be read or written (a disk full, a volume that is
// not there, a folder it cannot write): a failure of the archive, not of the file, which may pass.
var ErrUnavailable = errors.New("archive: unavailable")

// ErrCorrupted means the stored bytes no longer hash to their reference.
var ErrCorrupted = errors.New("archive: stored file is corrupted")

// ErrInvalidRef means the reference is not a SHA-256 in lowercase hexadecimal.
var ErrInvalidRef = errors.New("archive: invalid reference")

// Filesystem is the archive on a directory shared by every service, as contracts/archive
// describes it: the TypeScript services (@libredi/archive) read and write the same files.
//
//	<root>/objects/<2 hex>/<2 hex>/<sha256>   one file per content, read-only
//	<root>/tmp/<random>.part                  writes in progress
//
// A write goes to a temporary file, hashed as it is written, flushed to disk and read back, then
// is published with a hard link, which fails if the object exists: an object is never
// half-written and never replaced, except when the stored copy is damaged and the fresh one
// replaces it. Put returns once the object and every name that leads to it are on the disk.
type Filesystem struct {
	Root    string
	MaxSize int64 // largest file accepted by Put; zero means no limit

	disk disk // the system's when nil; tests replace it

	// flushed holds the folders of objects whose names this process has flushed to disk, by the 2
	// or 4 characters they stand for (65,792 at most): each costs its flush once.
	flushed sync.Map
}

func (f *Filesystem) fs() disk {
	if f.disk == nil {
		return osDisk{}
	}
	return f.disk
}

func (f *Filesystem) objects() string { return filepath.Join(f.Root, "objects") }

func (f *Filesystem) pathOf(ref Ref) string {
	return filepath.Join(f.objects(), string(ref[:2]), string(ref[2:4]), string(ref))
}

// Put implements Archive.
func (f *Filesystem) Put(ctx context.Context, r io.Reader) (Ref, int64, error) {
	tmpDir := filepath.Join(f.Root, "tmp")
	if err := f.fs().MkdirAll(tmpDir); err != nil {
		return "", 0, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	nonce := make([]byte, 16)
	_, _ = rand.Read(nonce)
	temp := filepath.Join(tmpDir, hex.EncodeToString(nonce)+".part")
	file, err := f.fs().Create(temp)
	if err != nil {
		return "", 0, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	defer func() { _ = f.fs().Remove(temp) }() // the object keeps its own link to the bytes

	h := sha256.New()
	read := &readErr{r: contextReader{ctx, r}}
	src := io.Reader(read)
	if f.MaxSize > 0 {
		src = io.LimitReader(src, f.MaxSize+1)
	}
	size, err := io.Copy(io.MultiWriter(file, h), src)
	tooLarge := f.MaxSize > 0 && size > f.MaxSize
	if err == nil && !tooLarge {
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
	case tooLarge:
		return "", 0, fmt.Errorf("%w: over %d bytes", ErrTooLarge, f.MaxSize)
	}
	ref := Ref(hex.EncodeToString(h.Sum(nil)))
	if err := f.publish(temp, ref); err != nil {
		return "", 0, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	return ref, size, nil
}

// publish gives a flushed temporary file its address.
func (f *Filesystem) publish(temp string, ref Ref) error {
	// Read back before it has an address: a disk that lost bytes without an error stores nothing.
	if written, err := f.hashFile(temp); err != nil {
		return fmt.Errorf("read back: %w", err)
	} else if written != string(ref) {
		return fmt.Errorf("the disk did not keep the bytes of %s: they hash to %s once written", ref, written)
	}
	target := f.pathOf(ref)
	folder := filepath.Dir(target)
	if err := f.prepareFolder(folder, string(ref)); err != nil {
		return err
	}
	if err := f.fs().Link(temp, target); err != nil {
		if !errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("publish: %w", err)
		}
		// Already there: the same bytes, unless the stored copy is damaged or cannot be read, in
		// which case the good copy just written replaces it.
		if stored, err := f.hashFile(target); err != nil || stored != string(ref) {
			if err := f.fs().Rename(temp, target); err != nil {
				return fmt.Errorf("repair: %w", err)
			}
		}
	}
	// For an object that was there too: whoever wrote it may have stopped before this.
	return f.fs().SyncDir(folder)
}

// prepareFolder makes the folder of an object, on the disk with the names that lead to it. One that
// is already there may come from a process that stopped before flushing its name, or that is about
// to: each process flushes it, once.
func (f *Filesystem) prepareFolder(folder, ref string) error {
	upper, lower := ref[:2], ref[:4]
	if _, err := f.fs().Stat(folder); errors.Is(err, fs.ErrNotExist) {
		if err := f.fs().MkdirAll(folder); err != nil {
			return err
		}
		f.flushed.Delete(upper)
		f.flushed.Delete(lower)
	} else if err != nil {
		return err
	}
	for _, step := range []struct {
		name    string
		holders []string // the folders that hold the names to flush
	}{{upper, []string{f.Root, f.objects()}}, {lower, []string{filepath.Dir(folder)}}} {
		if _, done := f.flushed.Load(step.name); done {
			continue
		}
		for _, holder := range step.holders {
			if err := f.fs().SyncDir(holder); err != nil {
				return err
			}
		}
		f.flushed.Store(step.name, struct{}{})
	}
	return nil
}

// Get implements Archive. The returned reader checks the hash when it reaches the end: it fails
// with ErrCorrupted, and keeps the last bytes, instead of returning a damaged file whole. So a
// reader that copies an object elsewhere never completes a damaged one.
func (f *Filesystem) Get(_ context.Context, ref Ref) (io.ReadCloser, error) {
	if !ref.Valid() {
		return nil, fmt.Errorf("%w %q", ErrInvalidRef, ref)
	}
	file, err := f.fs().Open(f.pathOf(ref))
	if err != nil {
		return nil, f.missing(err, ref)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	return &verifying{file: file, left: info.Size(), h: sha256.New(), want: string(ref)}, nil
}

// missing is ErrNotFound when err says that an object has no file, ErrUnavailable otherwise.
// Without its folder of objects, the archive is not there (a volume that is not mounted): nothing
// can be said of the object.
func (f *Filesystem) missing(err error, ref Ref) error {
	if errors.Is(err, fs.ErrNotExist) {
		if _, gone := f.fs().Stat(f.objects()); gone == nil {
			return fmt.Errorf("%w: %s", ErrNotFound, ref)
		}
	}
	return fmt.Errorf("%w: %w", ErrUnavailable, err)
}

// verifying reads an object of the size it had when opened. An object never changes: one that is
// now shorter or longer is damaged.
type verifying struct {
	file readFile
	left int64 // bytes still to come
	h    hash.Hash
	want string
	end  error // what every read answers from now on
}

func (v *verifying) Read(p []byte) (int, error) {
	if v.end != nil {
		return 0, v.end
	}
	if len(p) == 0 {
		return 0, nil
	}
	n := 0
	if v.left > 0 {
		var err error
		n, err = v.file.Read(p)
		v.h.Write(p[:n])
		v.left -= int64(n)
		switch {
		case err != nil && !errors.Is(err, io.EOF):
			v.end = fmt.Errorf("%w: %w", ErrUnavailable, err)
			return 0, v.end
		case err == nil && v.left > 0:
			return n, nil
		}
	}
	// The last bytes, kept until the whole is checked.
	v.end = v.check()
	if !errors.Is(v.end, io.EOF) {
		clear(p[:n])
		return 0, v.end
	}
	if n > 0 {
		return n, nil
	}
	return 0, io.EOF
}

// check is io.EOF for an object read whole, that ends where it should and hashes to its reference.
func (v *verifying) check() error {
	if v.left == 0 {
		var more [1]byte
		switch n, err := v.file.Read(more[:]); {
		case n > 0:
			return fmt.Errorf("%w: %s", ErrCorrupted, v.want)
		case err != nil && !errors.Is(err, io.EOF):
			return fmt.Errorf("%w: %w", ErrUnavailable, err)
		}
		if hex.EncodeToString(v.h.Sum(nil)) == v.want {
			return io.EOF
		}
	}
	return fmt.Errorf("%w: %s", ErrCorrupted, v.want)
}

func (v *verifying) Close() error { return v.file.Close() }

func (f *Filesystem) hashFile(path string) (string, error) {
	file, err := f.fs().Open(path)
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

// Stat returns the size of an object, without reading it.
func (f *Filesystem) Stat(_ context.Context, ref Ref) (int64, error) {
	if !ref.Valid() {
		return 0, fmt.Errorf("%w %q", ErrInvalidRef, ref)
	}
	info, err := f.fs().Stat(f.pathOf(ref))
	if err != nil {
		return 0, f.missing(err, ref)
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
