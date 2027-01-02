// Package dropfolder reads and writes the local folders an ERP exchanges files through.
//
// Writes are atomic: the file is written under a hidden temporary name, synced to disk,
// then published under its final name, so the ERP never reads a half-written file.
// Reads only pick up files that are complete: either unchanged across two scans, or
// announced by a marker file. Every path goes through os.Root, so a name can never reach
// outside the folder, even through a symbolic link.
package dropfolder

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/steady"
)

// Pickup modes.
const (
	PickupStable = "stable" // size and modification time unchanged across two scans (default)
	PickupMarker = "marker" // a marker file "<name><MarkerSuffix>" announces a complete file
)

// ErrExists means the folder already holds a file under the target name.
var ErrExists = errors.New("dropfolder: a file already exists under that name")

// Config describes one drop folder.
type Config struct {
	Dir          string `json:"dir"`                    // absolute path of the folder
	Pattern      string `json:"pattern,omitempty"`      // path.Match pattern on names; empty means every file
	Pickup       string `json:"pickup,omitempty"`       // stable (default) or marker
	MarkerSuffix string `json:"markerSuffix,omitempty"` // ".ok" when empty, for the marker mode
	DoneDir      string `json:"doneDir,omitempty"`      // subfolder for delivered files, "done" when empty
	ErrorDir     string `json:"errorDir,omitempty"`     // subfolder for unreadable files, "error" when empty
}

// Validate checks the configuration and fills in the defaults.
func (c *Config) Validate() error {
	var errs []error
	if !filepath.IsAbs(c.Dir) {
		errs = append(errs, fmt.Errorf("dir must be an absolute path, got %q", c.Dir))
	}
	if _, err := path.Match(c.Pattern, ""); err != nil {
		errs = append(errs, fmt.Errorf("pattern %q: %w", c.Pattern, err))
	}
	switch c.Pickup {
	case "":
		c.Pickup = PickupStable
	case PickupStable, PickupMarker:
	default:
		errs = append(errs, fmt.Errorf("pickup must be stable or marker, got %q", c.Pickup))
	}
	if c.MarkerSuffix == "" {
		c.MarkerSuffix = ".ok"
	}
	if c.DoneDir == "" {
		c.DoneDir = "done"
	}
	if c.ErrorDir == "" {
		c.ErrorDir = "error"
	}
	for _, name := range []string{c.MarkerSuffix, c.DoneDir, c.ErrorDir} {
		if CheckName(strings.TrimPrefix(name, ".")) != nil {
			errs = append(errs, fmt.Errorf("%q must be a plain name", name))
		}
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("drop folder %s: %w", c.Dir, err)
	}
	return nil
}

// CheckName accepts a plain file name: no directory part, not hidden, no control character.
func CheckName(name string) error {
	if name == "" || strings.HasPrefix(name, ".") || strings.ContainsAny(name, `/\`) || !filepath.IsLocal(name) {
		return fmt.Errorf("invalid file name %q", name)
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("invalid file name %q", name)
		}
	}
	return nil
}

// MaxDeliveryNameBytes bounds a delivered file's name in bytes of UTF-8: the 255 of most file
// systems, less what the temporary names add while a file is written (".<name>.<16 hex>.tmp" in
// a folder, ".<name>.<16>.<12>.part" over SFTP and FTP) and a marker's suffix.
const MaxDeliveryNameBytes = 200

// CheckDeliveryName accepts a name Libredi gives a file it delivers (#472): a plain name, as
// CheckName, that the file systems and the tools of a partner store and show as it is. As
// contracts/jobs/transport-deliver.schema.json says: none of the characters Windows refuses
// (/ \ : * ? " < > |), no C0 or C1 control, no bidirectional or zero-width character, no space
// or dot at either end, not a name Windows reserves (CON, NUL, COM1...), and at most
// MaxDeliveryNameBytes.
// The files an ERP drops are read with CheckName: they are its names, not Libredi's.
func CheckDeliveryName(name string) error {
	if err := CheckName(name); err != nil {
		return err
	}
	bad := func() error { return fmt.Errorf("file name %q is not one partners' systems keep as it is", name) }
	if len(name) > MaxDeliveryNameBytes || !utf8.ValidString(name) || strings.ContainsAny(name, `:*?"<>|`) ||
		strings.HasPrefix(name, " ") || strings.HasSuffix(name, " ") || strings.HasSuffix(name, ".") {
		return bad()
	}
	for _, r := range name {
		if (r >= 0x80 && r <= 0x9f) || r == 0x061c || (r >= 0x200b && r <= 0x200f) ||
			(r >= 0x2028 && r <= 0x202e) || (r >= 0x2060 && r <= 0x2069) || r == 0xfeff {
			return bad()
		}
	}
	// The name Windows sees: before the first dot, without the spaces it ignores there. ASCII
	// letters only are folded, as the contract does: "ı" is not "I" to Windows.
	upper := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' {
			return r - 'a' + 'A'
		}
		return r
	}, name)
	base, _, _ := strings.Cut(upper, ".")
	base = strings.TrimRight(base, " ")
	switch base {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return bad()
	}
	if digit, ok := portDigit(base); ok && (digit >= '1' && digit <= '9' || digit == '¹' || digit == '²' || digit == '³') {
		return bad()
	}
	return nil
}

// portDigit gives the one rune after COM or LPT, a superscript digit counting as one.
func portDigit(base string) (rune, bool) {
	for _, port := range []string{"COM", "LPT"} {
		if rest, ok := strings.CutPrefix(base, port); ok && utf8.RuneCountInString(rest) == 1 {
			r, _ := utf8.DecodeRuneInString(rest)
			return r, true
		}
	}
	return 0, false
}

// Write copies r into the folder as name, atomically, and never replaces an existing
// file (ErrExists). In the marker mode it then creates the marker file. The name is one
// Libredi chose (CheckDeliveryName).
func Write(ctx context.Context, c Config, name string, r io.Reader) error {
	if err := c.Validate(); err != nil {
		return err
	}
	if err := CheckDeliveryName(name); err != nil {
		return err
	}
	root, err := os.OpenRoot(c.Dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	if err := publish(ctx, root, name, r); err != nil {
		return err
	}
	if c.Pickup == PickupMarker {
		return publish(ctx, root, name+c.MarkerSuffix, strings.NewReader(""))
	}
	return nil
}

// WriteMarker creates the marker of name in the marker mode, when it is not there yet, and
// does nothing in the stable mode. It completes a Write that stopped between the file and
// its marker.
func WriteMarker(ctx context.Context, c Config, name string) error {
	if err := c.Validate(); err != nil {
		return err
	}
	if c.Pickup != PickupMarker {
		return nil
	}
	if err := CheckName(name); err != nil {
		return err
	}
	root, err := os.OpenRoot(c.Dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	if err := publish(ctx, root, name+c.MarkerSuffix, strings.NewReader("")); !errors.Is(err, ErrExists) {
		return err
	}
	return nil
}

func publish(ctx context.Context, root *os.Root, name string, r io.Reader) error {
	random := make([]byte, 8)
	_, _ = rand.Read(random)
	temp := "." + name + "." + hex.EncodeToString(random) + ".tmp"
	f, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return err
	}
	defer func() { _ = root.Remove(temp) }() // no-op once published
	_, err = io.Copy(f, contextReader{ctx, r})
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return fmt.Errorf("write %s: %w", name, err)
	}
	// A hard link publishes atomically and fails if the name is taken. Where links are not
	// supported (some network shares), fall back to a rename after a check.
	if err := root.Link(temp, name); errors.Is(err, fs.ErrExist) {
		return fmt.Errorf("%w: %s", ErrExists, name)
	} else if err != nil {
		if _, statErr := root.Lstat(name); statErr == nil {
			return fmt.Errorf("%w: %s", ErrExists, name)
		}
		if err := root.Rename(temp, name); err != nil {
			return fmt.Errorf("publish %s: %w", name, err)
		}
	}
	syncDir(root)
	return nil
}

// syncDir makes the new directory entry durable; it is best effort, as some file systems
// cannot sync a directory.
func syncDir(root *os.Root) {
	if d, err := root.Open("."); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}

// Received is one file read from the folder into the archive.
type Received struct {
	Dir  string
	Name string
	Ref  archive.Ref
	Size int64
	// ModTime is the time the file was written: with its name and Ref, the same when it is
	// delivered again, another when the ERP writes the same file again.
	ModTime time.Time
}

// Watcher scans a drop folder and hands complete files over.
type Watcher struct {
	Config  Config
	Archive archive.Archive
	// Deliver hands a file over. It must be idempotent on Name, ModTime and Ref: a crash between
	// Deliver and the move to the done folder delivers the file again.
	Deliver func(ctx context.Context, r Received) error
	// Leases, when set, lets replicas that share the folder scan it one at a time.
	Leases lease.Leaser
	Owner  string
	// Environment is the endpoint's: two deployments of the connectors, one per environment, may
	// share a database and name their folders alike, each on its own machine.
	Environment string
	// Interval is how long every replica leaves the folder alone after a scan, or longer when the
	// intake asked to wait; zero: they only scan it one at a time.
	Interval time.Duration
	// Name is the endpoint's identity, for Quarantine; the folder when empty.
	Name string
	// Quarantine, when set, counts the failures of each file and moves one that keeps failing,
	// or that the intake refuses for good (#275), to the error folder, where a person sees it.
	Quarantine *quarantine.Policy
	// Polled, when set, is told of each scan that went through the whole folder, clean when every
	// file of it was taken, or is to wait, without an error. Not of one that stopped on the way: the
	// intake or the archive no longer answered.
	Polled func(clean bool)
	// Changing, when set, is told of each file that changed at every scan for an hour or more, so that it
	// is never taken: once for each, with its name, and how many there are at each scan.
	Changing func(name string, files int)

	mu       sync.Mutex
	seen     map[string]observation
	changing steady.Files
	stopped  map[string]bool // the files earlier scans stopped at: they go last
}

type observation struct {
	size    int64
	modTime time.Time
}

// LeaseKey names the lease a scan runs under.
func (w *Watcher) LeaseKey() string { return "folder:" + w.Environment + ":" + w.Config.Dir }

// Scan picks up complete files once. Delivered files move to the done folder; files the
// archive refuses for good (too large) move to the error folder; a transient archive
// failure or a failed delivery leaves the file for the next scan. Concurrent calls on one
// Watcher run one after the other. It returns lease.ErrHeld when another replica holds the folder's lease,
// or scanned it within the interval.
func (w *Watcher) Scan(ctx context.Context) ([]Received, error) {
	if err := w.Config.Validate(); err != nil {
		return nil, err
	}
	if w.Leases == nil {
		return w.scan(ctx, nil)
	}
	var got []Received
	err := lease.Hold(ctx, w.Leases, w.LeaseKey(), w.Owner, time.Minute, func(ctx context.Context, h *lease.Held) error {
		err := obs.Caught(func() (err error) { got, err = w.scan(ctx, h); return err })
		if w.Interval > 0 {
			h.Rest(retry.Wait(err, w.Interval))
		}
		return err
	})
	if errors.Is(err, lease.ErrHeld) && w.Changing != nil {
		w.Changing("", 0) // the replica that scans says it
	}
	return got, err
}

func (w *Watcher) scan(ctx context.Context, h *lease.Held) ([]Received, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	c := w.Config
	root, err := os.OpenRoot(c.Dir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	dir, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	entries, err := dir.ReadDir(-1)
	_ = dir.Close()
	if err != nil {
		return nil, err
	}
	names := map[string]bool{}
	for _, e := range entries {
		names[e.Name()] = true
	}
	// The files earlier scans stopped at go last: if one of them is the cause after all, it does not
	// hold the others back.
	stopped := map[string]bool{}
	for name := range w.stopped {
		if names[name] {
			stopped[name] = true
		}
	}
	w.stopped = stopped
	slices.SortFunc(entries, func(a, b fs.DirEntry) int {
		if stopped[a.Name()] != stopped[b.Name()] {
			if stopped[b.Name()] {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name(), b.Name())
	})

	seen := map[string]observation{}
	var got []Received
	var errs []error
	endpoint := cmp.Or(w.Name, c.Dir)
	setAside := w.Quarantine.Skipper(ctx, endpoint) // one read of the store per scan
	cutShort := false
	started := time.Now()
	w.changing.Look()
	for i, e := range entries {
		name := e.Name()
		if !e.Type().IsRegular() || CheckName(name) != nil {
			continue // folders, links, hidden temporary files
		}
		if c.Pickup == PickupMarker && strings.HasSuffix(name, c.MarkerSuffix) {
			continue
		}
		if ok, _ := path.Match(c.Pattern, name); c.Pattern != "" && !ok {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue // removed meanwhile
		}
		var marker fs.FileInfo // what announced the file, in the marker mode
		if c.Pickup == PickupMarker {
			if !names[name+c.MarkerSuffix] {
				continue
			}
			if marker, err = root.Lstat(name + c.MarkerSuffix); err != nil {
				continue // removed meanwhile
			}
		} else {
			now := observation{info.Size(), info.ModTime()}
			seen[name] = now
			if before, ok := w.seen[name]; !ok || before != now {
				if ok {
					w.changed(name, started)
				}
				continue // new or still changing: look again next scan
			}
		}
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			w.observe(seen, entries[i+1:], started)
			cutShort = true
			break
		}
		key := quarantine.Key{Endpoint: endpoint, Name: name, Size: info.Size(), ModTime: info.ModTime()}
		if setAside(key) {
			continue // set aside and left in place: until released, or until it changes
		}
		var r Received
		err = obs.Caught(func() error {
			return w.take(ctx, root, h, name, observation{info.Size(), info.ModTime()}, marker, &r)
		})
		if r.Ref != "" {
			got = append(got, r)
			delete(seen, name)
		}
		if err == nil {
			w.Quarantine.Taken(ctx, key)
			continue
		}
		if _, later := retry.AfterOf(err); later || errors.Is(err, archive.ErrUnavailable) || shareDown(err) {
			// The intake asked to wait (a partner's quota), or it, the archive or the folder itself
			// is unavailable: not the file's failure, and the next file would get the same. The scan
			// stops here.
			errs = append(errs, err)
			w.stopped[name] = true
			w.observe(seen, entries[i+1:], started)
			cutShort = true
			break
		}
		if r.Ref != "" || ctx.Err() != nil || errors.Is(err, lease.ErrLost) {
			// Delivered, then not moved to done (the intake knows it: taken again, it gives the
			// same message), or the scan's problem: not a failure of the file.
			errs = append(errs, err)
			cutShort = cutShort || ctx.Err() != nil || errors.Is(err, lease.ErrLost)
			continue
		}
		if _, statErr := root.Lstat(name); errors.Is(statErr, fs.ErrNotExist) {
			errs = append(errs, err) // gone meanwhile: it failed nothing
			continue
		}
		errs = append(errs, w.failed(ctx, root, key, err))
	}
	w.seen = seen
	if w.Changing != nil {
		w.Changing("", w.changing.Told())
	}
	if w.Polled != nil && !cutShort {
		w.Polled(len(errs) == 0)
	}
	return got, errors.Join(errs...)
}

// observe records the size and time of the files a scan stopped before, so that they need not
// wait one more scan to be seen stable.
func (w *Watcher) observe(seen map[string]observation, rest []fs.DirEntry, at time.Time) {
	if w.Config.Pickup == PickupMarker {
		return
	}
	for _, e := range rest {
		if !e.Type().IsRegular() || CheckName(e.Name()) != nil {
			continue
		}
		if info, err := e.Info(); err == nil {
			now := observation{info.Size(), info.ModTime()}
			seen[e.Name()] = now
			if before, ok := w.seen[e.Name()]; ok && before != now {
				w.changed(e.Name(), at)
			}
		}
	}
}

// changed counts a file that is not as the scan before found it, and tells of one that never stays.
func (w *Watcher) changed(name string, at time.Time) {
	if w.changing.Changed(name, at) && w.Changing != nil {
		w.Changing(name, w.changing.Told())
	}
}

// failed counts a failure of a file, and moves it to the error folder when it is refused for
// good (too large for the archive, refused by the intake) or keeps failing. Its error never
// stops the scans.
func (w *Watcher) failed(ctx context.Context, root *os.Root, key quarantine.Key, err error) error {
	c := w.Config
	code, forGood := "FAILED", retry.IsPermanent(err)
	switch {
	case errors.Is(err, archive.ErrTooLarge):
		code, forGood = "TOO_LARGE", true
	case forGood:
		code = "REFUSED"
	}
	if !w.Quarantine.Failed(ctx, key, code, forGood) {
		return retry.NotPermanent(err)
	}
	where, moveErr := moveListed(root, key.Name, c.ErrorDir, observation{key.Size, key.ModTime})
	if errors.Is(moveErr, errRewritten) {
		return retry.NotPermanent(err) // another file under that name: the next scan looks at it
	}
	if moveErr == nil && c.Pickup == PickupMarker {
		_ = root.Remove(key.Name + c.MarkerSuffix) // the marker of a file that is not there
	}
	// Left in place when the move failed: skipped all the same, until it changes.
	if qErr := w.Quarantine.SetAside(ctx, key, code, where); qErr != nil {
		return errors.Join(retry.NotPermanent(err), moveErr, qErr)
	}
	return errors.Join(fmt.Errorf("%s set aside (%s): %w", key.Name, code, retry.NotPermanent(err)), moveErr)
}

// take archives a file, delivers it and moves it aside. It says in got that the file was delivered as
// soon as it was, whatever comes after.
func (w *Watcher) take(ctx context.Context, root *os.Root, h *lease.Held, name string, listed observation, marker fs.FileInfo, got *Received) error {
	c := w.Config
	f, err := openRegular(root, name)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }() // a bug in between; otherwise closed below, before the file moves
	ref, size, err := w.Archive.Put(ctx, f)
	_ = f.Close()
	if err != nil {
		// failed sends a refusal that will not change (too large) to the error folder; a
		// transient failure (disk full, backend unreachable) leaves it for the next scan.
		return fmt.Errorf("archive %s: %w", name, err)
	}
	// The ERP may have rewritten the file while it was read: leave it for the next scan.
	if size != listed.size || !unchanged(root, name, listed) {
		return nil
	}
	r := Received{Dir: c.Dir, Name: name, Ref: ref, Size: size, ModTime: listed.modTime}
	if err := w.Deliver(ctx, r); err != nil {
		return fmt.Errorf("deliver %s: %w", name, err)
	}
	*got = r
	if h != nil {
		if err := h.Confirm(ctx); err != nil {
			return fmt.Errorf("%s left in place: %w", name, err)
		}
	}
	// Delivered. A file written meanwhile under the same name is another one, which nothing took yet: it
	// stays for the next scan, instead of going to the done folder unread (#682).
	if _, err := moveListed(root, name, c.DoneDir, listed); errors.Is(err, errRewritten) {
		if marker == nil {
			return nil
		}
		return removeServed(root, name, c.MarkerSuffix, marker)
	} else if err != nil {
		return err
	}
	if c.Pickup == PickupMarker {
		_ = root.Remove(name + c.MarkerSuffix)
	}
	return nil
}

// removeServed removes the marker of a file that was taken and then written again, and says so: it
// announced the first file, and the next one may be half written. A marker written since is the next
// file's, and stays. Its modification time does not tell: an ERP may copy the same marker each time,
// with its times.
func removeServed(root *os.Root, name, suffix string, served fs.FileInfo) error {
	now, err := root.Lstat(name + suffix)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !os.SameFile(now, served) || now.Size() != served.Size() || !now.ModTime().Equal(served.ModTime()) ||
		!changedAt(now).Equal(changedAt(served)) {
		return nil
	}
	if err := root.Remove(name + suffix); err != nil {
		return err
	}
	if _, err := root.Lstat(name); err != nil {
		return nil // the file was taken away, and no other one waits
	}
	return fmt.Errorf("%s changed after it was taken: left until its marker %s is written again", name, name+suffix)
}

// errNotRegular is a name of the folder that is no longer a regular file when it is opened.
var errNotRegular = errors.New("not a regular file")

// openRegular opens a file of the folder to read it, and refuses anything else, whatever the
// listing said: what the name holds may have changed since. It never waits for it, as the open of
// a FIFO would.
func openRegular(root *os.Root, name string) (*os.File, error) {
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = fmt.Errorf("%s: %w", name, errNotRegular)
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

func unchanged(root *os.Root, name string, listed observation) bool {
	info, err := root.Lstat(name)
	return err == nil && info.Size() == listed.size && info.ModTime().Equal(listed.modTime)
}

// shareDown reports whether reading a file failed as it does when the folder is a network share
// that went away for a moment, rather than for the file. A file that fails so alone goes last
// (Watcher.stopped), and is not set aside.
func shareDown(err error) bool {
	for _, e := range []syscall.Errno{syscall.EIO, syscall.ESTALE, syscall.ENOTCONN, syscall.ETIMEDOUT, syscall.EHOSTDOWN,
		syscall.EHOSTUNREACH, syscall.ENETUNREACH, syscall.ECONNRESET, syscall.ENODEV} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

// errRewritten is a name that holds another file than the one listed: it is left where it is.
var errRewritten = errors.New("rewritten since it was listed")

// link is os.Root.Link, for the tests of a share that has no hard links.
var link = (*os.Root).Link

// putBack looks at a file moved to where, and moves it back to name when it is not the file listed
// (errRewritten).
func putBack(root *os.Root, name, where string, listed observation) error {
	if unchanged(root, where, listed) {
		return nil
	}
	// Link fails when the name is taken again, where a rename would replace that third file.
	if err := link(root, where, name); err != nil {
		// A share without hard links (SMB): a rename, while the name is free.
		if _, taken := root.Lstat(name); errors.Is(taken, fs.ErrNotExist) && root.Rename(where, name) == nil {
			return errRewritten
		}
		return fmt.Errorf("a file written under the name of another while it was taken is in %s, unread: %w", where, err)
	}
	if err := root.Remove(where); err != nil {
		return err
	}
	return errRewritten
}

// moveListed moves the file that was listed under name, and no other, into the subfolder sub: an ERP
// that exports under one fixed name may write the next file while the intake answers for this one,
// and that file, moved unread, would be lost. What was moved is looked at once more, and put back
// when it is not the file listed.
func moveListed(root *os.Root, name, sub string, listed observation) (string, error) {
	if !unchanged(root, name, listed) {
		return "", errRewritten
	}
	where, err := moveAsideTo(root, name, sub)
	if err != nil {
		if _, gone := root.Lstat(name); errors.Is(gone, fs.ErrNotExist) {
			return "", errRewritten // taken away meanwhile
		}
		return "", err
	}
	return where, putBack(root, name, where, listed)
}

// moveAsideTo moves name into the subfolder sub, and returns where it went: a name already
// there gets a suffix.
func moveAsideTo(root *os.Root, name, sub string) (string, error) {
	if err := root.Mkdir(sub, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
		return "", err
	}
	target := path.Join(sub, name)
	if _, err := root.Lstat(target); err == nil {
		target += "." + strconv.FormatInt(time.Now().UnixNano(), 10)
	}
	if err := root.Rename(name, target); err != nil {
		return "", fmt.Errorf("move %s to %s: %w", name, sub, err)
	}
	return target, nil
}

// ContextReader reads r until ctx is done.
func ContextReader(ctx context.Context, r io.Reader) io.Reader { return contextReader{ctx, r} }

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
