package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"slices"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/commit"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// ErrConflict means the remote already holds a different file under the target name.
var ErrConflict = errors.New("remote: a different file already exists under that name")

// Pusher uploads archived files into one remote directory.
//
// Guarantees, and their limits:
//   - The partner never sees a partial file: bytes go to a unique temporary name
//     (".<name>.<ref>.<nonce>.part"), created exclusively on SFTP, renamed at the end.
//   - Once the rename succeeded, the file counts as delivered and is never sent again by
//     this push, even if the confirmation that follows fails.
//   - A push retried after a lost reply, or repeated later, finds the same bytes under the
//     target name and does not upload them again. This only holds while the file is still
//     in the folder: once the partner consumed it, a new push delivers it again. The
//     caller's own record of deliveries is the real guard against duplicates.
//   - No overwrite: a different file under the target name fails with ErrConflict, and
//     the rename itself refuses to replace a file on servers whose rename fails when the
//     target exists (OpenSSH's sftp-server). Most FTP servers replace the target on RNTO,
//     and a LIST-based check can miss a file the server hides, so on FTP the guarantee is
//     best effort between the check and the rename.
type Pusher struct {
	Dial    Dialer
	Dir     string // remote directory, for example "/in"
	Archive archive.Archive
	Retry   retry.Policy // zero value means retry.Default
	// AttemptTimeout bounds one attempt, connection included; ten minutes when zero.
	AttemptTimeout time.Duration

	// KeepOpen, when set, is how long the session of a delivery stays open for the next one: a backlog
	// of thousands of files would else log in once for each, which takes longer than most files do and is
	// what servers limit.
	KeepOpen time.Duration

	mu   sync.Mutex
	idle []*pushSession // between two deliveries, the one used last at the end
	// left are the temporary files of the tries that lost their connection: the next session removes
	// them, or a server that goes down in the middle of each upload would fill with them for a day.
	left []leftover
}

type leftover struct {
	temp  string
	tries int
}

const (
	maxLeft       = 1000 // bounds the temporary files remembered
	maxLeftTries  = 3    // the times a server may answer that it does not remove one
	maxLeftAtOnce = 50   // how many one session tries, before its own delivery
)

// leave removes a temporary file, or remembers it for the next sessions.
func (p *Pusher) leave(s Session, temp string, tries int) {
	err := s.Remove(temp)
	if err == nil || errors.Is(err, fs.ErrNotExist) || retry.IsPermanent(classify(err)) {
		return // gone, or this account may not remove it: the partner does
	}
	if answered(err) {
		tries++
	}
	if tries >= maxLeftTries {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.left) < maxLeft {
		p.left = append(p.left, leftover{temp, tries})
	}
}

// clear removes some of the temporary files earlier sessions left. Best effort, as they do no harm.
func (p *Pusher) clear(s Session) {
	p.mu.Lock()
	n := min(len(p.left), maxLeftAtOnce)
	left := slices.Clone(p.left[:n])
	p.left = slices.Delete(p.left, 0, n)
	p.mu.Unlock()
	for _, l := range left {
		p.leave(s, l.temp, l.tries)
	}
}

// Delivery is the confirmation of an upload: the file is in place under its final name.
type Delivery struct {
	RemotePath     string
	Ref            archive.Ref
	Size           int64
	Attempts       int
	AlreadyPresent bool // an earlier attempt or push had already delivered the same bytes
}

// Push uploads the archived file ref as name. Transient errors are retried with backoff;
// authentication failures, host key mismatches, missing folders and refused permissions
// are not.
func (p *Pusher) Push(ctx context.Context, name string, ref archive.Ref) (Delivery, error) {
	if err := checkName(name); err != nil {
		return Delivery{}, err
	}
	if !ref.Valid() {
		return Delivery{}, fmt.Errorf("invalid archive reference %q", ref)
	}
	policy := p.Retry
	if policy == (retry.Policy{}) {
		policy = retry.Default
	}
	timeout := p.AttemptTimeout
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}
	d := Delivery{RemotePath: path.Join(p.Dir, name), Ref: ref}
	attempts, err := retry.Do(ctx, policy, func(ctx context.Context, _ int) error {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		size, present, err := p.attempt(ctx, d.RemotePath, ref)
		d.Size, d.AlreadyPresent = size, present
		return classify(err)
	})
	d.Attempts = attempts
	if err != nil {
		return d, fmt.Errorf("push %s: %w", d.RemotePath, err)
	}
	return d, nil
}

func (p *Pusher) attempt(ctx context.Context, target string, ref archive.Ref) (int64, bool, error) {
	s, size, same, err := p.look(ctx, target, ref)
	if s == nil {
		return 0, false, err
	}
	well := false
	defer func() { p.done(s, well) }() // not after a panic either
	if err == nil && !same {
		p.clear(s)
		size, err = p.upload(ctx, s, target, ref)
	}
	well = err == nil
	return size, same, err
}

// upload sends the file under a temporary name, and gives it its own once it is whole.
func (p *Pusher) upload(ctx context.Context, s Session, target string, ref archive.Ref) (int64, error) {
	src, err := p.Archive.Get(ctx, ref)
	if errors.Is(err, archive.ErrUnavailable) {
		return 0, err // the archive's disk or volume, which may come back: tried again
	}
	if err != nil {
		return 0, retry.Permanent(err)
	}
	defer func() { _ = src.Close() }()
	temp := path.Join(path.Dir(target), "."+path.Base(target)+"."+string(ref[:16])+"."+nonce()+".part")
	renamed := false
	defer func() {
		if !renamed { // and when the answer to its creation was lost: it may be there
			p.leave(s, temp, 0)
		}
	}()
	w, err := s.Create(temp)
	if err != nil {
		return 0, fmt.Errorf("create %s: %w", temp, err)
	}
	size, err := send(w, src)
	if errors.Is(err, archive.ErrCorrupted) {
		err = retry.Permanent(err) // reading it again would not change it
	}
	if err != nil {
		return 0, fmt.Errorf("write %s: %w", temp, err)
	}
	// From here the partner may have the file, whatever we learn of it.
	end, err := commit.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer end()
	if err := s.Rename(temp, target); err != nil {
		// The rename may have happened with its reply lost, or another replica delivered
		// the same bytes first: check before retrying. The deferred Remove clears the
		// temporary file if it is still there.
		if _, same, checkErr := delivered(s, target, ref); checkErr == nil && same {
			return size, nil
		}
		return 0, fmt.Errorf("rename %s: %w", temp, err)
	}
	renamed = true
	// Delivered. The partner may already have taken the file, so "not found" is fine; a
	// different size means someone else wrote there, which a retry cannot fix.
	e, err := s.Stat(target)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return size, nil // delivered; only the confirmation failed
	case e.Size != size:
		return size, retry.Permanent(fmt.Errorf("confirm %s: remote size %d, sent %d", target, e.Size, size))
	}
	return size, nil
}

// send copies src to w and closes it, also when a bug ends the copy: an upload left open would hold
// its session, and the removal of the temporary file would be sent in the middle of it.
func send(w io.WriteCloser, src io.Reader) (size int64, err error) {
	defer func() {
		if closeErr := w.Close(); err == nil {
			err = closeErr
		}
	}()
	return io.Copy(w, src)
}

// delivered reports whether target exists with the content ref, and fails with a
// permanent ErrConflict when it exists with other content.
func delivered(s Session, target string, ref archive.Ref) (int64, bool, error) {
	if _, err := s.Stat(target); errors.Is(err, fs.ErrNotExist) {
		return 0, false, nil
	} else if err != nil {
		return 0, false, fmt.Errorf("stat %s: %w", target, err)
	}
	sum, size, err := remoteSHA256(s, target)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, false, nil // consumed meanwhile
	}
	if err != nil {
		return 0, false, fmt.Errorf("read back %s: %w", target, err)
	}
	if sum != string(ref) {
		return 0, false, retry.Permanent(fmt.Errorf("%w: %s", ErrConflict, target))
	}
	return size, true, nil
}
