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
	"sync/atomic"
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
	opened  atomic.Bool
}

func (f *Filesystem) fs() disk {
	if f.disk == nil {
		return osDisk{}
	}
	return f.disk
}

func (f *Filesystem) objects() string { return filepath.Join(f.Root, "objects") }
func (f *Filesystem) tmp() string     { return filepath.Join(f.Root, "tmp") }

// open makes the folders of a new archive, once. A volume that goes later is not an archive that is
// new: nothing is made in its mount point, and every call fails with ErrUnavailable.
func (f *Filesystem) open() error {
	if f.opened.Load() {
		return nil
	}
	for _, folder := range []string{f.objects(), f.tmp()} {
		if err := f.fs().MkdirAll(folder); err != nil {
			return fmt.Errorf("%w: %w", ErrUnavailable, err)
		}
	}
	f.opened.Store(true)
	return nil
}

func (f *Filesystem) pathOf(ref Ref) string {
	return filepath.Join(f.objects(), string(ref[:2]), string(ref[2:4]), string(ref))
}

// Put implements Archive.
func (f *Filesystem) Put(ctx context.Context, r io.Reader) (Ref, int64, error) {
	if err := f.open(); err != nil {
		return "", 0, err
	}
	nonce := make([]byte, 16)
	_, _ = rand.Read(nonce)
	temp := filepath.Join(f.tmp(), hex.EncodeToString(nonce)+".part")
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
	// Read back before it has an address: bytes that changed in memory while they were written, or
	// that the file system did not take though it said so, are never an object.
	if written, err := f.hashFile(temp); err != nil {
		return fmt.Errorf("read back: %w", err)
	} else if written != string(ref) {
		return fmt.Errorf("the bytes of %s hash to %s once written", ref, written)
	}
	target := f.pathOf(ref)
	created, err := f.link(temp, target, string(ref))
	if err != nil {
		return fmt.Errorf("publish: %w", err)
	}
	if !created {
		// Already there: the same bytes, dated from now since they were stored again (the clean-up of
		// files that nothing refers to goes by it). A stored copy that is damaged, cannot be read or
		// went meanwhile is replaced by the good one just written.
		stored, err := f.hashFile(target)
		if err == nil && stored == string(ref) {
			err = f.fs().Touch(target)
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return fmt.Errorf("date: %w", err)
			}
		}
		if err != nil || stored != string(ref) {
			if err := f.fs().Rename(temp, target); err != nil {
				return fmt.Errorf("repair: %w", err)
			}
		}
	}
	// For an object that was there too: whoever wrote it may have stopped before this.
	return f.fs().SyncDir(filepath.Dir(target))
}

// link gives temp the name target; false when there is an object already.
func (f *Filesystem) link(temp, target, ref string) (bool, error) {
	for {
		_, known := f.flushed.Load(ref[:4])
		if !known {
			if err := f.prepareFolder(filepath.Dir(target), ref); err != nil {
				return false, err
			}
		}
		switch err := f.fs().Link(temp, target); {
		case err == nil:
			return true, nil
		case errors.Is(err, fs.ErrExist):
			return false, nil
		case !known || !errors.Is(err, fs.ErrNotExist):
			return false, err
		}
		f.flushed.Clear() // the folder went, emptied by hand: made again
	}
}

// prepareFolder makes the folder of an object, and flushes the names that lead to it. One that is
// already there may come from a process that stopped before flushing its name, or that is about to:
// each process flushes it, once.
func (f *Filesystem) prepareFolder(folder, ref string) error {
	upper := filepath.Dir(folder)
	_, err := f.fs().Stat(upper)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	_, known := f.flushed.Load(ref[:2])
	known = known && err == nil
	if err := f.fs().MkdirAll(folder); err != nil {
		return err
	}
	if !known {
		if err := errors.Join(f.fs().SyncDir(f.Root), f.fs().SyncDir(f.objects())); err != nil {
			return err
		}
		f.flushed.Store(ref[:2], struct{}{})
	}
	if err := f.fs().SyncDir(upper); err != nil {
		return err
	}
	f.flushed.Store(ref[:4], struct{}{})
	return nil
}

// Get implements Archive. The returned reader checks the hash when it reaches the end: it fails
// with ErrCorrupted, and keeps the last bytes, instead of returning a damaged file whole. So a
// reader that copies an object elsewhere never completes a damaged one.
func (f *Filesystem) Get(_ context.Context, ref Ref) (io.ReadCloser, error) {
	if !ref.Valid() {
		return nil, fmt.Errorf("%w %q", ErrInvalidRef, ref)
	}
	if err := f.open(); err != nil {
		return nil, err
	}
	file, size, err := f.openFile(f.pathOf(ref))
	if err != nil {
		return nil, f.missing(err, ref)
	}
	return &verifying{file: file, left: size, h: sha256.New(), want: string(ref)}, nil
}

// openFile opens a file of the archive, which is a regular one or nothing (errNotAFile), and gives
// its size, which an object keeps for good.
func (f *Filesystem) openFile(path string) (readFile, int64, error) {
	file, err := f.fs().Open(path)
	if err != nil {
		return nil, 0, err
	}
	info, err := file.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = errNotAFile
	}
	if err != nil {
		_ = file.Close()
		return nil, 0, err
	}
	return file, info.Size(), nil
}

// missing is what an error on the file of an object says of it: ErrNotFound when there is none,
// ErrCorrupted when something else has its place, ErrUnavailable when it says nothing of it.
// Without its folder of objects, the archive is not there (a volume that is not mounted): nothing
// can be said of the object.
func (f *Filesystem) missing(err error, ref Ref) error {
	if errors.Is(err, errNotAFile) {
		return fmt.Errorf("%w: %s: %w", ErrCorrupted, ref, err)
	}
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
	file, size, err := f.openFile(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = file.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(file, size+1)); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// Stat returns the size of an object, without reading it.
func (f *Filesystem) Stat(_ context.Context, ref Ref) (int64, error) {
	if !ref.Valid() {
		return 0, fmt.Errorf("%w %q", ErrInvalidRef, ref)
	}
	if err := f.open(); err != nil {
		return 0, err
	}
	info, err := f.fs().Lstat(f.pathOf(ref))
	if err == nil && !info.Mode().IsRegular() {
		err = errNotAFile
	}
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
