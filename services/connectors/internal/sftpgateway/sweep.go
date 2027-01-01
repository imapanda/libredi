package sftpgateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Folders of a user's in folder, the same as the rule's (infra/sftpgo/upload-rule.json).
const (
	InDir        = "/in"
	ProcessedDir = "/in/.processed"
	RejectedDir  = "/in/.rejected" // files the intake refuses for good, set aside for a person
)

// Sweeper sends again the files an upload left in a user's in folder (#421). The rule of
// SFTPGo posts each upload to the Hook once; on any answer but 2xx (the api or the
// connectors restarting, PostgreSQL unavailable, a call slower than SFTPGo's timeout) it
// stops, and the file stays in /in. The sweeper lists /in of each user, and every file
// older than After goes through the same steps as the hook: the archive, then the intake
// with the same idempotency key, so that a file the hook did record gives the same message.
// The file then moves to /in/.processed, as the rule would have moved it; a file the intake
// refuses for good, or one too large, moves to /in/.rejected, and is logged as an error.
//
// A file recorded (or refused for good) but that cannot be moved out of /in after MaxTries
// sweeps is left alone until the service restarts, and logged once more: a person must look at
// it. Any other failure (the intake, the archive or SFTPGo unavailable) leaves the file for
// the next sweep, however many times. When the intake asks to wait (429: the partner's quota),
// the user's files are not sent again before the time it gave.
type Sweeper struct {
	API      *API
	Users    []string
	After    time.Duration // a file this old was not handled by the hook; 10 min when zero
	Intake   Intake
	Archive  archive.Archive
	MaxSize  int64        // as the hook's; 50 MiB when zero
	MaxFiles int          // files handled per user and sweep; 100 when zero
	MaxTries int          // sweeps a file recorded is not moved before it is left alone; 3 when zero
	Log      *slog.Logger // where each file left in /in is reported
	Now      func() time.Time

	mu    sync.Mutex
	tries map[string]map[string]tries // user -> file -> its failed sweeps
	waits map[string]time.Time        // user -> when the intake may take its files again
	stale map[string]map[string]bool  // user -> files under a temporary name reported already
}

// StaleTemporary is how long a file may keep a temporary name (Temporary) in an in folder
// before the sweeper reports it, once: the client did not rename it, or its real name is one
// Libredi takes for a temporary one ("report.part"). It is not recorded; a person must look.
const StaleTemporary = 24 * time.Hour

// tries counts the failed sweeps of a file: all of them (the first is logged as an error, the
// next ones as warnings), and those that recorded the file but could not move it.
type tries struct{ failed, notMoved int }

// SweepReport counts what a sweep did, for the metrics.
type SweepReport struct {
	Recorded int // files sent again and recorded, moved to /in/.processed
	Rejected int // files refused for good, moved to /in/.rejected
	Failed   int // files left in /in for the next sweep
	// Listed counts the users whose in folder was read: none, when SFTPGo does not answer.
	Listed int
	// Left counts the files that have stayed in an in folder for more than a day (StaleTemporary),
	// whatever keeps them there: a temporary name, a name that is refused, the partner's quota, a
	// move that fails. A person must look at them.
	Left int
}

// Sweep looks at the in folder of every user once. The error joins what failed; the files
// that did not fail are handled whatever happened to the others.
func (s *Sweeper) Sweep(ctx context.Context) (SweepReport, error) {
	var report SweepReport
	var errs []error
	for _, user := range s.Users {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		if err := s.sweepUser(ctx, user, &report); err != nil {
			errs = append(errs, fmt.Errorf("user %q: %w", user, err))
		}
	}
	return report, errors.Join(errs...)
}

// Errors of one file that are not failures: it is looked at again on the next sweep.
var (
	errGone    = errors.New("the file is no longer there")
	errChanged = errors.New("the file changed since it was listed: still being written")
)

// errNotMoved is a file the intake answered for (recorded, or refused for good) that could not
// be moved out of /in: that, and only that, repeats by itself at every sweep.
var errNotMoved = errors.New("not moved out of the in folder")

func (s *Sweeper) sweepUser(ctx context.Context, user string, report *SweepReport) error {
	entries, err := s.API.List(ctx, user, InDir)
	var status *StatusError
	if errors.As(err, &status) && status.Status == 404 {
		report.Listed++
		return nil // no in folder yet: nothing was uploaded
	}
	if err != nil {
		return err
	}
	report.Listed++
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Name, b.Name) })
	dirs := map[string]bool{}
	for _, e := range entries {
		if e.Dir() {
			dirs[path.Join(InDir, e.Name)] = true
		}
	}
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	after := cmp(s.After, 10*time.Minute)
	maxFiles, maxTries := cmp(s.MaxFiles, 100), cmp(s.MaxTries, 3)

	s.mu.Lock()
	previous, wait, reported := s.tries[user], s.waits[user], s.stale[user]
	s.mu.Unlock()
	// Files under a temporary name for more than StaleTemporary, reported once each: the others
	// of the listing are forgotten.
	stale := map[string]bool{}
	for _, e := range entries {
		if e.Regular() && !strings.HasPrefix(e.Name, ".") && now().Sub(e.LastModified) >= StaleTemporary {
			report.Left++
		}
		if !e.Regular() || !Temporary(e.Name) || CheckName(e.Name) != nil ||
			now().Sub(e.LastModified) < StaleTemporary {
			continue
		}
		id := e.Name + "\x00" + strconv.FormatInt(e.Size, 10) + "\x00" + e.LastModified.String()
		if !reported[id] {
			s.Log.Warn("a file has kept a temporary name in the in folder for more than a day, so it is not recorded: the client did not rename it, or its name is one Libredi takes for a temporary one; a person must look",
				"user", user, "file", path.Join(InDir, e.Name), "ageHours", int(now().Sub(e.LastModified).Hours()))
		}
		stale[id] = true
	}
	s.mu.Lock()
	if s.stale == nil {
		s.stale = map[string]map[string]bool{}
	}
	s.stale[user] = stale
	s.mu.Unlock()
	if now().Before(wait) {
		return nil // the intake asked to wait: nothing is downloaded again before
	}
	// The files to send again: hidden files are SFTPGo's own (.processed, uploads in progress)
	// and the sweeper's, and a client's temporary name is a file it has not renamed yet, still
	// incomplete (Temporary). Those that failed least go first, so that files failing sweep
	// after sweep do not take the MaxFiles places of the others.
	type file struct {
		Entry
		id string
		t  tries
	}
	var files []file
	failures := map[string]tries{} // the files of this listing that failed: the others are forgotten
	for _, e := range entries {
		if !e.Regular() || Temporary(e.Name) || CheckName(e.Name) != nil ||
			now().Sub(e.LastModified) < after {
			continue
		}
		id := e.Name + "\x00" + strconv.FormatInt(e.Size, 10) + "\x00" + e.LastModified.String()
		if t, ok := previous[id]; ok {
			failures[id] = t // kept as it is unless this sweep gets to the file
		}
		files = append(files, file{e, id, previous[id]})
	}
	slices.SortStableFunc(files, func(a, b file) int { return a.t.failed - b.t.failed })
	var errs []error
	handled := 0
	for _, f := range files {
		e, id, t := f.Entry, f.id, f.t
		if t.notMoved >= maxTries {
			continue // left alone: logged when it was given up
		}
		if handled == maxFiles || ctx.Err() != nil {
			break // the next sweep takes the others
		}
		handled++
		rejected, err := s.resend(ctx, user, e, now(), dirs, t.failed)
		if later, ok := retry.AfterOf(err); ok {
			// The intake unavailable, or the partner's quota (#480, 429): not the file's failure,
			// and the user's next files would get the same. They wait for the next sweep, or for
			// the time the intake gave.
			report.Failed++
			t.failed++ // logged as a warning from now on
			failures[id] = t
			errs = append(errs, err)
			if later > 0 {
				s.mu.Lock()
				if s.waits == nil {
					s.waits = map[string]time.Time{}
				}
				s.waits[user] = now().Add(later)
				s.mu.Unlock()
				s.Log.Warn("the intake asked to wait: the user's uploads are sent again later", "user", user,
					"waitSeconds", int(later.Seconds()))
			}
			break
		}
		switch {
		case errors.Is(err, errGone), errors.Is(err, errChanged):
			s.Log.Warn("an upload left in the in folder was not taken", "user", user, "file", path.Join(InDir, e.Name),
				"reason", err.Error())
		case err != nil:
			report.Failed++
			t.failed++
			if errors.Is(err, errNotMoved) {
				t.notMoved++
			}
			failures[id] = t
			errs = append(errs, err)
			if t.notMoved == maxTries {
				s.Log.Error("an upload left in the in folder cannot be moved out of it: left alone until a restart, a person must look",
					"user", user, "file", path.Join(InDir, e.Name), "tries", t.failed)
			}
		case rejected:
			report.Rejected++
			delete(failures, id)
		default:
			report.Recorded++
			delete(failures, id)
		}
	}
	s.mu.Lock()
	if s.tries == nil {
		s.tries = map[string]map[string]tries{}
	}
	s.tries[user] = failures
	s.mu.Unlock()
	return errors.Join(errs...)
}

func cmp[T int | int64 | time.Duration](v, otherwise T) T {
	if v <= 0 {
		return otherwise
	}
	return v
}

// resend handles one file left in /in. rejected is true when it was set aside. failed is
// how many sweeps failed on it before: the first finding is an error in the logs, the
// next ones a warning.
func (s *Sweeper) resend(ctx context.Context, user string, e Entry, now time.Time, dirs map[string]bool, failed int) (rejected bool, err error) {
	file := path.Join(InDir, e.Name)
	log := s.Log.With("user", user, "file", file, "ageSeconds", int(now.Sub(e.LastModified).Seconds()))
	if failed == 0 {
		log.Error("an upload was left in the in folder, its hook call having failed: sending it again")
	} else {
		log.Warn("an upload left in the in folder is still not recorded: trying again", "tries", failed)
	}
	limit := cmp(s.MaxSize, 50<<20)
	if e.Size > limit {
		return true, s.setAside(ctx, user, e, now, dirs, log, "larger than the intake accepts")
	}
	// Streamed from SFTPGo to the archive, never more than the size listed: the sweeper holds a
	// few kilobytes of a file, and a file that grew is left for a later sweep.
	body, err := s.API.Open(ctx, user, file)
	var status *StatusError
	switch {
	case errors.As(err, &status) && status.Status == 404:
		return false, errGone // moved meanwhile, or a name SFTPGo's listing could not render
	case err != nil:
		return false, err
	}
	ref, size, err := s.Archive.Put(ctx, archive.Exactly(body, e.Size))
	_ = body.Close()
	switch {
	case errors.Is(err, archive.ErrTooLarge), errors.Is(err, io.ErrUnexpectedEOF):
		return false, errChanged // not the size listed: still being written, and nothing stored
	case errors.Is(err, archive.ErrUnavailable):
		return false, retry.Later(err) // the archive's failure: the user's other files would get it too
	case err != nil:
		return false, err
	case size != e.Size:
		return false, errChanged
	}
	u := Upload{User: user, Path: file, FileName: e.Name, Ref: ref, Size: size,
		IdempotencyKey: uploadKey(user, file, string(ref))}
	id, err := s.Intake.Receive(ctx, u)
	if errors.Is(err, ErrRejected) {
		return true, s.setAside(ctx, user, e, now, dirs, log, "refused by the intake")
	}
	if err != nil {
		return false, err
	}
	// Recorded: a failed move leaves the file for the next sweep, which gets the same message.
	if err := s.moveTo(ctx, user, e, ProcessedDir, now, dirs); err != nil {
		return false, fmt.Errorf("recorded as message %s, then %w: %w", id, errNotMoved, err)
	}
	log.Info("an upload left in the in folder is recorded", "messageId", id)
	return false, nil
}

func (s *Sweeper) setAside(ctx context.Context, user string, e Entry, now time.Time, dirs map[string]bool, log *slog.Logger, why string) error {
	if err := s.moveTo(ctx, user, e, RejectedDir, now, dirs); err != nil {
		return fmt.Errorf("%s, then %w: %w", why, errNotMoved, err)
	}
	log.Error("an upload left in the in folder is set aside in "+RejectedDir, "reason", why)
	return nil
}

// moveTo moves a file of /in to dir under a unique name, as the rule does: "<unix
// nanoseconds>-<name>", the name shortened when it is long. A file already gone (the rule
// moved it meanwhile, its hook call having succeeded after all) counts as moved.
func (s *Sweeper) moveTo(ctx context.Context, user string, e Entry, dir string, now time.Time, dirs map[string]bool) error {
	if !dirs[dir] {
		if err := s.API.Mkdir(ctx, user, dir); err != nil {
			return err
		}
		dirs[dir] = true
	}
	err := s.API.Move(ctx, user, path.Join(InDir, e.Name), path.Join(dir, strconv.FormatInt(now.UnixNano(), 10)+"-"+shortName(e.Name)))
	var status *StatusError
	if errors.As(err, &status) && status.Status == 404 {
		return nil
	}
	return err
}

// shortName keeps a name under 200 bytes once prefixed with a time, so that the move does
// not fail on the 255 bytes most file systems allow: a long name keeps its beginning, cut
// on a character, and a hash of the whole.
func shortName(name string) string {
	if len(name) <= 180 {
		return name
	}
	cut := 150
	for cut > 0 && !utf8.RuneStart(name[cut]) {
		cut--
	}
	sum := sha256.Sum256([]byte(name))
	return name[:cut] + "-" + hex.EncodeToString(sum[:8])
}

// CheckName accepts a plain file name of SFTPGo's listing: no path, no control character.
func CheckName(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") || !utf8.ValidString(name) ||
		strings.ContainsRune(name, utf8.RuneError) {
		return fmt.Errorf("invalid file name %q", name)
	}
	for _, r := range name {
		if r < 0x20 || (r >= 0x7f && r < 0xa0) {
			return fmt.Errorf("invalid file name %q", name)
		}
	}
	return nil
}
