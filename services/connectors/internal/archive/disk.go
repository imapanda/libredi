package archive

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"syscall"
	"time"
)

// disk is what the archive asks of a file system: the system's, or the one of the crash tests,
// which forgets what was not flushed.
type disk interface {
	MkdirAll(path string) error
	Create(path string) (writeFile, error)  // a new file: fails when there is one
	Open(path string) (readFile, error)     // errNotAFile for a link, which it does not follow
	Lstat(path string) (fs.FileInfo, error) // of the link itself, for a link
	Stat(path string) (fs.FileInfo, error)
	Link(from, to string) error
	Rename(from, to string) error
	Remove(path string) error
	// Touch dates a file from now. A file of another user, and any file where the file system has no
	// dates, keeps the one it has.
	Touch(path string) error
	// SyncDir flushes the names a folder holds.
	SyncDir(path string) error
}

type writeFile interface {
	io.WriteCloser
	Sync() error
}

type readFile interface {
	io.ReadCloser
	Stat() (fs.FileInfo, error)
}

// errNotAFile means that something at the address of an object is not one: a link, a folder, a
// pipe, a device.
var errNotAFile = errors.New("not a regular file")

type osDisk struct{}

func (osDisk) MkdirAll(path string) error { return os.MkdirAll(path, 0o750) }

func (osDisk) Create(path string) (writeFile, error) {
	return os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o440)
}

// Open opens a regular file: a link is not followed, a pipe is not waited for.
func (osDisk) Open(path string) (readFile, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, syscall.ELOOP) {
		return nil, errNotAFile
	}
	return f, err
}

func (osDisk) Lstat(path string) (fs.FileInfo, error) { return os.Lstat(path) }
func (osDisk) Stat(path string) (fs.FileInfo, error)  { return os.Stat(path) }
func (osDisk) Link(from, to string) error             { return os.Link(from, to) }
func (osDisk) Rename(from, to string) error           { return os.Rename(from, to) }
func (osDisk) Touch(path string) error {
	now := time.Now()
	err := os.Chtimes(path, now, now)
	if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EINVAL) ||
		errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.ENOSYS) {
		return nil
	}
	return err
}

func (osDisk) Remove(path string) error { return os.Remove(path) }

// SyncDir fails when the names may not be on the disk. Some file systems cannot flush a folder and
// say so, with one of the errors that contracts/archive lists: they are taken as they are.
func (osDisk) SyncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	err = dir.Sync()
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.ENOSYS) {
		err = nil
	}
	return errors.Join(err, dir.Close())
}
