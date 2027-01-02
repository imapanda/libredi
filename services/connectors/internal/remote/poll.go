package remote

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/steady"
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
//
// A remote file is removed (or moved) only after all of this held: the transfer ended
// cleanly, the bytes received match the size listed, the file did not change between the
// listing and the end of the download, Deliver succeeded, and this replica still holds the
// endpoint's lease. Otherwise the file stays for a later poll.
type Poller struct {
	Endpoint string // stable name of the remote endpoint; also the lease key
	Dial     Dialer
	Dir      string // remote directory to poll
	Pattern  string // path.Match pattern on file names; empty means every file
	// MoveTo is the remote directory a file moves to once delivered, under a name that
	// starts with the time and the archive reference, so a name the partner reuses every
	// day never collides. Empty means the file is deleted.
	MoveTo  string
	Archive archive.Archive
	// Deliver hands a received file over, for example by enqueuing a job. It must be
	// idempotent on RemotePath, ModTime and Ref: a crash between Deliver and the removal of the
	// remote file downloads that file again on the next poll.
	Deliver func(ctx context.Context, r Received) error

	// TakeUnstable turns off the stability check. By default a file is taken only once
	// two polls in a row listed it with the same size and modification time, so a partner
	// that writes under the final name is not read half-way. Set it for partners that
	// upload under a temporary name and rename at the end.
	TakeUnstable bool
	// MaxSize skips larger files without downloading them; zero means no limit here
	// (the archive may still refuse a file). Whatever it is, a download never goes past the
	// size the server listed: a server that sends more is cut there, and nothing is stored.
	MaxSize int64
	// TooLarge, when set, is told of each file over MaxSize, once per size and time of the
	// file: it is left in place, and reported again only once it changes.
	TooLarge func(remotePath string, size int64)
	// MaxFiles bounds the files one poll downloads, DefaultMaxFiles when zero: a folder of
	// 10,000 files is taken over several polls, each of bounded time, rather than in one poll
	// that runs past its timeout. The files after are still looked at, for the stability check.
	// The next poll goes on with them, and comes within a second rather than after the interval,
	// without another listing for a minute (listingLasts): names that sort first do not keep the
	// others waiting.
	MaxFiles int
	// Quarantine, when set, counts the failures of each file and sets aside one that keeps
	// failing, or that the intake refuses for good (#275): moved to QuarantineDir when there
	// is one, left in place otherwise, and never taken again until released or changed.
	Quarantine    *quarantine.Policy
	QuarantineDir string
	// Polled, when set, is told of each poll that went through its whole listing, clean when every
	// file of it was taken, or is to wait, without an error, and the listing was not cut before others
	// (Cut). Not of one that stopped on the way: the server, the intake or the archive no longer answered.
	Polled func(clean bool)
	// Changing, when set, is told of each file that changed at every listing for an hour or more, so that
	// it is never taken: once for each, with its name, and how many there are at each listing.
	Changing func(name string, files int)

	// Cut, when set, is told of a folder whose listing is longer than the connectors read, once until it
	// is whole again, with how many entries were read: the files after them come as those are taken.
	Cut func(entries int)

	// RefusedPause, when set, is how long every replica leaves the endpoint alone once it refused the login, or
	// this poller for another reason that trying again could make worse: Run goes on after it, where it
	// ends without.
	RefusedPause time.Duration

	Leases      lease.Leaser
	Owner       string        // this replica's identity, for the lease
	LeaseTTL    time.Duration // one minute when zero
	PollTimeout time.Duration // bounds one poll, connection included; ten minutes when zero

	mu       sync.Mutex
	seen     map[string]Entry // previous listing, for the stability check
	tooLarge map[string]Entry // files over MaxSize already reported
	longer   map[string]Entry // files the server sent more of than it listed, already reported
	stopped  map[string]bool  // the files earlier polls stopped at: they go last
	changing steady.Files     // the files that differ from one listing to the next
	next     string           // the poll that took MaxFiles files stopped after this name
	cut      bool             // the last listing was
	rest     []Entry          // the files it left, as it listed them at listed
	listed   time.Time
}

// listingLasts is how long the files of a listing that one poll did not get to are taken without
// another: a folder of 100,000 files would else be listed 200 times (#852). A file that changed since is
// refused once downloaded, as it is not what was listed (checkUnchanged).
const listingLasts = time.Minute

func cmpBool(a, b bool) int {
	switch {
	case a == b:
		return 0
	case !a:
		return -1
	default:
		return 1
	}
}

// PollOnce takes the endpoint's lease, then downloads, delivers and removes (or moves)
// every matching file. It returns lease.ErrHeld when another replica holds the lease.
// A failing file does not stop the others; the errors come back joined.
func (p *Poller) PollOnce(ctx context.Context) ([]Received, error) {
	received, _, err := p.pollOnce(ctx, 0)
	return received, err
}

func (p *Poller) leaseKey() string { return "remote:" + p.Endpoint }

// pollOnce is PollOnce, and the wait before the next poll: with an interval, every replica
// leaves the endpoint alone until then.
func (p *Poller) pollOnce(ctx context.Context, interval time.Duration) (received []Received, wait time.Duration, err error) {
	// What a server answers, a library parses: a panic there is the failure of this endpoint.
	defer obs.Recovered(&err)
	wait = interval
	if p.Dial == nil || p.Archive == nil || p.Deliver == nil || p.Leases == nil || p.Owner == "" {
		return nil, wait, errors.New("poller: Dial, Archive, Deliver, Leases and Owner are required")
	}
	if p.Pattern != "" {
		if _, err := path.Match(p.Pattern, ""); err != nil {
			return nil, wait, fmt.Errorf("pattern %q: %w", p.Pattern, err)
		}
	}
	ttl := p.LeaseTTL
	if ttl <= 0 {
		ttl = time.Minute
	}
	timeout := p.PollTimeout
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}
	err = lease.Hold(ctx, p.Leases, p.leaseKey(), p.Owner, ttl, func(ctx context.Context, h *lease.Held) error {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		// A poll that meets a bug is a poll that failed: the endpoint rests after it too.
		err := obs.Caught(func() (err error) { received, err = p.poll(ctx, h, timeout); return err })
		wait = p.waitAfter(err, interval)
		h.Rest(wait)
		return err
	})
	if errors.Is(err, lease.ErrHeld) { // the replica that polls takes the files this one had left
		p.mu.Lock()
		p.rest = nil
		p.mu.Unlock()
	}
	return received, wait, err
}

// waitAfter is the wait after a poll: the interval, or the wait the intake asked for
// (Retry-After), whichever is longer; a second when the poll took MaxFiles files and others wait.
func (p *Poller) waitAfter(err error, interval time.Duration) time.Duration {
	if interval <= 0 {
		return 0
	}
	if retry.IsPermanent(err) {
		return max(interval, p.RefusedPause)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.next != "" && err == nil {
		return min(interval, time.Second)
	}
	return retry.Wait(err, interval)
}

func (p *Poller) poll(ctx context.Context, h *lease.Held, timeout time.Duration) ([]Received, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s, closeSession, err := open(ctx, p.Dial)
	if err != nil {
		return nil, err
	}
	defer closeSession()
	files, errs, err := p.files(ctx, s)
	if err != nil {
		return nil, err
	}
	maxFiles := cmp.Or(p.MaxFiles, DefaultMaxFiles)
	var received []Received
	cutShort := false
	for i, e := range files {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			cutShort = true
			break
		}
		if i == maxFiles {
			p.next, p.rest = files[i-1].Name, files[i:] // the next poll goes on there
			break
		}
		key := p.key(e)
		started := time.Now()
		var r Received
		err := obs.Caught(func() error { return p.fetch(ctx, s, h, e, &r) })
		if r.Ref != "" {
			received = append(received, r)
			delete(p.seen, e.Name)
		}
		if err == nil {
			p.Quarantine.Taken(ctx, key)
			continue
		}
		if bug := (*obs.PanicError)(nil); errors.As(err, &bug) {
			// Nobody knows what the session was in the middle of: it ends here. The next poll tries
			// this file after the others, and sets it aside if it goes on.
			p.stopped[e.Name] = true
			if r.Ref == "" {
				err = p.failed(ctx, s, key, e, err)
			}
			errs = append(errs, err)
			cutShort = true
			break
		}
		if errors.Is(err, errLonger) {
			// Most likely still being written: not a failure of the file. Left until it changes.
			p.longer[e.Name] = e
			errs = append(errs, err)
			continue
		}
		if _, later := retry.AfterOf(err); later || errors.Is(err, archive.ErrUnavailable) {
			// The intake asked to wait (a partner's quota), or it or the archive is unavailable:
			// not the file's failure, and the next file would get the same. The poll stops here.
			errs = append(errs, err)
			cutShort = true
			p.stopped[e.Name] = true
			break
		}
		// From here on, an error is about this file: never the endpoint's, which would end its
		// polling (Run), unless failed says so.
		about := retry.NotPermanent(err)
		if r.Ref == "" && errors.Is(ctx.Err(), context.DeadlineExceeded) {
			// The poll ended during this file. It goes last in the next one; and it is its failure
			// when it had most of the poll: too large for the connection, it would otherwise be
			// started again for ever.
			p.stopped[e.Name] = true
			if deadline, _ := ctx.Deadline(); deadline.Sub(started) > timeout/2 {
				about = p.failed(context.WithoutCancel(ctx), s, key, e, about)
			}
			errs = append(errs, about)
			break
		}
		if r.Ref != "" || ctx.Err() != nil || errors.Is(err, lease.ErrLost) {
			// Delivered, then not removed (the intake knows it: downloaded again, it gives the
			// same message), or the poll's problem: not a failure of the file.
			errs = append(errs, about)
			cutShort = cutShort || ctx.Err() != nil || errors.Is(err, lease.ErrLost)
			continue
		}
		// Whose failure? A file gone meanwhile failed nothing; a server that no longer answers
		// fails the poll, not the file. Only a file still there, on a server that answers, counts.
		if _, statErr := s.Stat(path.Join(p.Dir, e.Name)); errors.Is(statErr, fs.ErrNotExist) {
			errs = append(errs, about)
			continue
		} else if statErr != nil && !errors.Is(statErr, fs.ErrPermission) {
			errs = append(errs, about, fmt.Errorf("the server no longer answers: %w", statErr))
			p.stopped[e.Name] = true
			cutShort = true
			break
		}
		errs = append(errs, p.failed(ctx, s, key, e, err))
	}
	if p.Polled != nil && !cutShort {
		// All the files read of a cut listing are taken, and others may be behind what stays: each new
		// listing could be filled with files that are never taken, and hide them for ever.
		hidden := p.cut && p.next == ""
		p.Polled(len(errs) == 0 && !hidden)
	}
	return received, errors.Join(errs...)
}

func (p *Poller) key(e Entry) quarantine.Key {
	return quarantine.Key{Endpoint: p.Endpoint, Name: e.Name, Size: e.Size, ModTime: e.ModTime}
}

// files returns the files to take, in order: those the last poll left, or those of a listing that are
// as the one before found them. errs says what is wrong with others, reported once each.
func (p *Poller) files(ctx context.Context, s Session) (files []Entry, errs []error, err error) {
	rest := p.rest
	p.rest = nil
	if len(rest) > 0 && time.Since(p.listed) < listingLasts {
		p.next = ""
		return rest, nil, nil
	}
	entries, err := s.List(p.Dir)
	// The first files of a folder with too many are taken: it goes down, and the others come (#793).
	cut := errors.Is(err, replies.ErrTooLong) && len(entries) > 0
	if err != nil && !cut {
		return nil, nil, fmt.Errorf("list %s: %w", p.Dir, err)
	}
	p.listed = time.Now()
	p.changing.Look()
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Name, b.Name) })
	if p.next != "" { // the last poll took MaxFiles files: this one goes on after them
		i, _ := slices.BinarySearchFunc(entries, p.next, func(e Entry, name string) int { return strings.Compare(e.Name, name) })
		for i < len(entries) && entries[i].Name <= p.next {
			i++
		}
		entries = append(entries[i:len(entries):len(entries)], entries[:i]...)
		p.next = ""
	}
	// The files earlier polls stopped at (the server answered no more, or the intake did not take
	// the file for a reason it says is not the file's) go last: if one of them is the cause after
	// all, it no longer holds the others back.
	stopped := p.stopped
	p.stopped = map[string]bool{}
	for _, e := range entries {
		if stopped[e.Name] {
			p.stopped[e.Name] = true
		}
	}
	if len(p.stopped) > 0 {
		slices.SortStableFunc(entries, func(a, b Entry) int {
			return cmpBool(p.stopped[a.Name], p.stopped[b.Name])
		})
	}

	previous, reported, longer := p.seen, p.tooLarge, p.longer
	p.seen = make(map[string]Entry, len(entries))
	p.tooLarge = make(map[string]Entry)
	p.longer = make(map[string]Entry)
	setAside := p.Quarantine.Skipper(ctx, p.Endpoint) // one read of the store per listing
	writing := 0
	for _, e := range entries {
		if e.Dir || checkName(e.Name) != nil || strings.HasPrefix(e.Name, ".") {
			continue // directories, odd names and hidden or in-progress uploads
		}
		if ok, _ := path.Match(p.Pattern, e.Name); p.Pattern != "" && !ok {
			continue
		}
		p.seen[e.Name] = e
		if before, ok := previous[e.Name]; !p.TakeUnstable && (!ok || !sameFile(before, e)) {
			if ok && p.changing.Changed(e.Name, p.listed) && p.Changing != nil {
				p.Changing(e.Name, p.changing.Told())
			}
			writing++
			continue // new or still changing: look again next poll
		}
		if p.MaxSize > 0 && e.Size > p.MaxSize {
			p.tooLarge[e.Name] = e
			if before, ok := reported[e.Name]; ok && sameFile(before, e) {
				continue // reported when it was first seen
			}
			if p.TooLarge != nil {
				p.TooLarge(path.Join(p.Dir, e.Name), e.Size)
			}
			errs = append(errs, fmt.Errorf("%s: %d bytes, over the %d limit: left in place", path.Join(p.Dir, e.Name), e.Size, p.MaxSize))
			continue
		}
		if setAside(p.key(e)) {
			continue // set aside: until released, or until it changes
		}
		if before, ok := longer[e.Name]; ok && sameFile(before, e) {
			p.longer[e.Name] = e // the server sends more than it lists: reported once, until it changes
			continue
		}
		files = append(files, e)
	}
	if p.Changing != nil {
		p.Changing("", p.changing.Told())
	}
	if cut && !p.cut && p.Cut != nil {
		p.Cut(len(entries))
	}
	p.cut = cut
	if cut && len(files)+writing == 0 { // and it would never go down
		return nil, nil, errors.Join(append(errs, fmt.Errorf("list %s: %w, and none of the first %d is a file to take", p.Dir, err, len(entries)))...)
	}
	return files, errs, nil
}

// failed counts a failure of a file, and sets it aside when it is refused for good or keeps
// failing. Its error never stops the poller: Run stops on the endpoint's own permanent errors.
func (p *Poller) failed(ctx context.Context, s Session, key quarantine.Key, e Entry, err error) error {
	code := "FAILED"
	if retry.IsPermanent(err) {
		code = "REFUSED"
	}
	if !p.Quarantine.Failed(ctx, key, code, retry.IsPermanent(err)) {
		return retry.NotPermanent(err)
	}
	where := ""
	var moveErr error
	if p.QuarantineDir != "" {
		from := path.Join(p.Dir, e.Name)
		to := path.Join(p.QuarantineDir, time.Now().UTC().Format("20060102T150405.000000000Z")+"-"+e.Name)
		if now, err2 := s.Stat(from); err2 == nil && !sameFile(now, e) {
			return retry.NotPermanent(err) // another file under that name (#682): the next poll looks at it
		}
		if moveErr = s.Rename(from, to); moveErr == nil {
			where = to
		} else {
			moveErr = fmt.Errorf("move %s to %s: %w", from, p.QuarantineDir, moveErr)
		}
	}
	// Left in place when there is no quarantine folder, or the move failed: skipped all the same.
	if qErr := p.Quarantine.SetAside(ctx, key, code, where); qErr != nil {
		return errors.Join(retry.NotPermanent(err), moveErr, qErr)
	}
	if where == "" && !p.Quarantine.Remembers() {
		// Nowhere to put it and nothing to remember it: offered again at the next poll.
		return errors.Join(fmt.Errorf("%s refused (%s), left in place: %w", path.Join(p.Dir, e.Name), code, retry.NotPermanent(err)), moveErr)
	}
	return errors.Join(fmt.Errorf("%s set aside (%s): %w", path.Join(p.Dir, e.Name), code, retry.NotPermanent(err)), moveErr)
}

func sameFile(a, b Entry) bool { return a.Size == b.Size && a.ModTime.Equal(b.ModTime) }

// DefaultMaxFiles is how many files a poll downloads at most.
const DefaultMaxFiles = 500

// errLonger is a download the server sent more of than it listed: reported once, then left
// until the file changes.
var errLonger = errors.New("the server sent more than the size it listed")

// fetch downloads a file, delivers it and removes or moves it. It says in taken that the file was
// delivered as soon as it was, whatever comes after.
func (p *Poller) fetch(ctx context.Context, s Session, h *lease.Held, e Entry, taken *Received) error {
	remotePath := path.Join(p.Dir, e.Name)
	if w, ok := s.(watcher); ok {
		if err := w.Watch(remotePath, e); err != nil {
			return fmt.Errorf("stat %s: %w", remotePath, err)
		}
	}
	r, err := s.Open(remotePath)
	if err != nil {
		return fmt.Errorf("open %s: %w", remotePath, err)
	}
	// The size listed, or nothing stored: a cut transfer and a longer one leave no object.
	ref, size, err := p.Archive.Put(ctx, archive.Exactly(r, e.Size))
	// Only Close tells a complete transfer from a cut one (FTP 226 against 426).
	if closeErr := r.Close(); err == nil && closeErr != nil {
		err = fmt.Errorf("transfer not confirmed: %w", closeErr)
	}
	if errors.Is(err, archive.ErrTooLarge) {
		return fmt.Errorf("download %s: %w: %w", remotePath, errLonger, err)
	}
	if err != nil {
		return fmt.Errorf("download %s: %w", remotePath, err)
	}
	if size != e.Size {
		return fmt.Errorf("download %s: got %d bytes, listed %d: left for the next poll", remotePath, size, e.Size)
	}
	if err := checkUnchanged(s, remotePath, e); err != nil {
		return err
	}
	got := Received{Endpoint: p.Endpoint, RemotePath: remotePath, Ref: ref, Size: size, ModTime: e.ModTime}
	if err := p.Deliver(ctx, got); err != nil {
		return fmt.Errorf("deliver %s: %w", remotePath, err)
	}
	*taken = got
	// Irreversible step: check the file again, and that this replica still holds the lease.
	if err := checkUnchanged(s, remotePath, e); err != nil {
		return err
	}
	if err := h.Confirm(ctx); err != nil {
		return fmt.Errorf("%s left in place: %w", remotePath, err)
	}
	if p.MoveTo != "" {
		moved := time.Now().UTC().Format("20060102T150405.000000000Z") + "-" + string(ref[:12]) + "-" + e.Name
		err = s.Rename(remotePath, path.Join(p.MoveTo, moved))
	} else {
		err = s.Remove(remotePath)
	}
	if err != nil {
		return fmt.Errorf("clean up %s after delivery: %w", remotePath, err)
	}
	return nil
}

// watcher is a Session that must be told of a file before it is read, for its Stat to tell cheaply
// whether the file changed since.
type watcher interface {
	Watch(p string, listed Entry) error
}

// checkUnchanged fails when the remote file's size or modification time moved since the
// listing: the partner is still writing it, and it stays for a later poll.
func checkUnchanged(s Session, remotePath string, listed Entry) error {
	now, err := s.Stat(remotePath)
	if err != nil {
		return fmt.Errorf("stat %s: %w", remotePath, err)
	}
	if !sameFile(now, listed) {
		return fmt.Errorf("%s changed while being read: left for the next poll", remotePath)
	}
	return nil
}

// Run polls every interval until ctx is done: one poll an interval for all the replicas of a
// database, whichever does it (lease.Held.Rest). Polls that are another replica's are silent;
// other errors go to onError, which may be nil. A permanent connection failure (wrong password,
// host key mismatch) stops Run after reporting it, or with RefusedPause makes every replica wait that
// long: polling again with a wrong password could lock the partner's account.
func (p *Poller) Run(ctx context.Context, interval time.Duration, onError func(error)) error {
	return lease.Every(ctx, p.Leases, p.leaseKey(), p.Owner, interval, func(ctx context.Context) (time.Duration, error) {
		_, wait, err := p.pollOnce(ctx, interval)
		if errors.Is(err, lease.ErrHeld) && p.Changing != nil {
			p.Changing("", 0) // the replica that polls says it
		}
		if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil && onError != nil {
			onError(err)
		}
		if p.RefusedPause > 0 {
			err = retry.NotPermanent(err)
		}
		return wait, err
	})
}
