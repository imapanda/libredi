package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// ErrConflict means the remote already holds a different file under the target name.
var ErrConflict = errors.New("remote: a different file already exists under that name")

// Pusher uploads archived files into one remote directory.
type Pusher struct {
	Dial    Dialer
	Dir     string // remote directory, for example "/in"
	Archive archive.Archive
	Retry   retry.Policy // zero value means retry.Default
}

// Delivery is the confirmation of an upload: the file is in place under its final name
// with the expected size.
type Delivery struct {
	RemotePath     string
	Ref            archive.Ref
	Size           int64
	Attempts       int
	AlreadyPresent bool // an earlier attempt or push had already delivered the same bytes
}

// Push uploads the archived file ref as name. Each attempt writes ".<name>.<ref>.part"
// then renames it, so the partner never sees a partial file. Before writing, and after a
// failed rename, Push checks the target: the same bytes mean the file was delivered (a
// reply was lost), different bytes are a permanent ErrConflict. Transient errors are
// retried with backoff.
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
	d := Delivery{RemotePath: path.Join(p.Dir, name), Ref: ref}
	attempts, err := retry.Do(ctx, policy, func(ctx context.Context, _ int) error {
		size, present, err := p.attempt(ctx, d.RemotePath, ref)
		d.Size, d.AlreadyPresent = size, present
		return err
	})
	d.Attempts = attempts
	if err != nil {
		return d, fmt.Errorf("push %s: %w", d.RemotePath, err)
	}
	return d, nil
}

func (p *Pusher) attempt(ctx context.Context, target string, ref archive.Ref) (int64, bool, error) {
	s, closeSession, err := open(ctx, p.Dial)
	if err != nil {
		return 0, false, err
	}
	defer closeSession()

	if size, same, err := delivered(s, target, ref); err != nil || same {
		return size, same, err
	}

	src, err := p.Archive.Get(ctx, ref)
	if err != nil {
		return 0, false, retry.Permanent(err)
	}
	defer func() { _ = src.Close() }()
	temp := path.Join(path.Dir(target), "."+path.Base(target)+"."+string(ref[:16])+".part")
	w, err := s.Create(temp)
	if err != nil {
		return 0, false, fmt.Errorf("create %s: %w", temp, err)
	}
	size, err := io.Copy(w, src)
	if closeErr := w.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = s.Remove(temp)
		return 0, false, fmt.Errorf("write %s: %w", temp, err)
	}
	if err := s.Rename(temp, target); err != nil {
		// The rename may have happened with its reply lost: check before retrying.
		if _, same, checkErr := delivered(s, target, ref); checkErr == nil && same {
			return size, false, nil
		}
		return 0, false, fmt.Errorf("rename %s: %w", temp, err)
	}
	e, err := s.Stat(target)
	if err != nil {
		return 0, false, fmt.Errorf("confirm %s: %w", target, err)
	}
	if e.Size != size {
		return 0, false, fmt.Errorf("confirm %s: remote size %d, sent %d", target, e.Size, size)
	}
	return size, false, nil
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
	if err != nil {
		return 0, false, fmt.Errorf("read back %s: %w", target, err)
	}
	if sum != string(ref) {
		return 0, false, retry.Permanent(fmt.Errorf("%w: %s", ErrConflict, target))
	}
	return size, true, nil
}
