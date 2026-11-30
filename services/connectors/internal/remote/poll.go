package remote

import (
	"context"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
)

// Received is one file downloaded into the archive. The job that follows carries Ref,
// never the bytes.
type Received struct {
	Endpoint   string
	RemotePath string
	Ref        archive.Ref
	Size       int64
	ModTime    time.Time
}

// Poller downloads the files of one remote directory into the archive.
type Poller struct {
	Endpoint string // stable name of the remote endpoint; also the lease key
	Dial     Dialer
	Dir      string // remote directory to poll
	Pattern  string // path.Match pattern on file names; empty means every file
	// MoveTo is the remote directory a file moves to once delivered. Empty means the file
	// is deleted.
	MoveTo string
	// MinAge skips files modified more recently than this, for partners that upload under
	// the final name. Zero takes every file.
	MinAge  time.Duration
	Archive archive.Archive
	// Deliver hands a received file over, for example by enqueuing a job. It must be
	// idempotent on Ref: a crash between Deliver and the removal of the remote file
	// downloads that file again on the next poll.
	Deliver func(ctx context.Context, r Received) error

	Leases   lease.Leaser
	Owner    string        // this replica's identity, for the lease
	LeaseTTL time.Duration // zero means one minute
}

// PollOnce takes the endpoint's lease, then downloads, delivers and removes (or moves)
// every matching file. It returns lease.ErrHeld when another replica holds the lease.
// A failing file does not stop the others; the errors come back joined.
func (p *Poller) PollOnce(ctx context.Context) ([]Received, error) {
	if p.Pattern != "" {
		if _, err := path.Match(p.Pattern, ""); err != nil {
			return nil, fmt.Errorf("pattern %q: %w", p.Pattern, err)
		}
	}
	ttl := p.LeaseTTL
	if ttl <= 0 {
		ttl = time.Minute
	}
	var received []Received
	err := lease.Hold(ctx, p.Leases, "remote:"+p.Endpoint, p.Owner, ttl, func(ctx context.Context) error {
		var err error
		received, err = p.poll(ctx)
		return err
	})
	return received, err
}

func (p *Poller) poll(ctx context.Context) ([]Received, error) {
	s, closeSession, err := open(ctx, p.Dial)
	if err != nil {
		return nil, err
	}
	defer closeSession()
	entries, err := s.List(p.Dir)
	if err != nil {
		return nil, fmt.Errorf("list %s: %w", p.Dir, err)
	}
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Name, b.Name) })

	var received []Received
	var errs []error
	for _, e := range entries {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		if e.Dir || checkName(e.Name) != nil || strings.HasPrefix(e.Name, ".") {
			continue // directories, odd names and hidden or in-progress uploads
		}
		if ok, _ := path.Match(p.Pattern, e.Name); p.Pattern != "" && !ok {
			continue
		}
		if p.MinAge > 0 && !e.ModTime.IsZero() && time.Since(e.ModTime) < p.MinAge {
			continue // may still be uploading: take it on a later poll
		}
		r, err := p.fetch(ctx, s, e)
		if r.Ref != "" {
			received = append(received, r)
		}
		if err != nil {
			errs = append(errs, err)
		}
	}
	return received, errors.Join(errs...)
}

func (p *Poller) fetch(ctx context.Context, s Session, e Entry) (Received, error) {
	remotePath := path.Join(p.Dir, e.Name)
	r, err := s.Open(remotePath)
	if err != nil {
		return Received{}, fmt.Errorf("open %s: %w", remotePath, err)
	}
	ref, size, err := p.Archive.Put(ctx, r)
	_ = r.Close()
	if err != nil {
		return Received{}, fmt.Errorf("download %s: %w", remotePath, err)
	}
	got := Received{Endpoint: p.Endpoint, RemotePath: remotePath, Ref: ref, Size: size, ModTime: e.ModTime}
	if err := p.Deliver(ctx, got); err != nil {
		return Received{}, fmt.Errorf("deliver %s: %w", remotePath, err)
	}
	if p.MoveTo != "" {
		err = s.Rename(remotePath, path.Join(p.MoveTo, e.Name))
	} else {
		err = s.Remove(remotePath)
	}
	if err != nil {
		return got, fmt.Errorf("clean up %s after delivery: %w", remotePath, err)
	}
	return got, nil
}

// Run polls every interval until ctx is done. Polls skipped because another replica holds
// the lease are silent; other errors go to onError, which may be nil.
func (p *Poller) Run(ctx context.Context, interval time.Duration, onError func(error)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if _, err := p.PollOnce(ctx); err != nil && !errors.Is(err, lease.ErrHeld) && onError != nil && ctx.Err() == nil {
			onError(err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
