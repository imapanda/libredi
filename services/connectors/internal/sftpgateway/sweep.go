package sftpgateway

import (
	gocmp "cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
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
// older than After goes through the same steps as the hook: the archive, then the intake,
// unless the api has the file already: the hook did record it, and its answer was lost or the
// move failed.
// The file then moves to /in/.processed, as the rule would have moved it; a file the intake
// refuses for good, or one too large, moves to /in/.rejected, and is logged as an error.
//
// A file recorded (or refused for good) but that cannot be moved out of /in after MaxTries
// sweeps is left alone until the service restarts, and logged once more: a person must look at
// it. Any other failure (the intake, the archive or SFTPGo unavailable) leaves the file for
// the next sweep, however many times. When the intake asks to wait (429: the partner's quota),
// the user's files are not sent again before the time it gave.
//
// SFTPGo's defender counts each call it refuses against the address of the connectors, and a
// banned address is refused for every user, longer at each call (#646). So the sweeper calls as a
// user SFTPGo refused (not created yet, removed, without allow_api_key_auth) one at a time,
// refusalPause apart, and not at all for a while once it is banned.
type Sweeper struct {
	API      *API
	Users    []string
	After    time.Duration // a file this old was not handled by the hook; 10 min when zero
	Intake   SweepIntake
	Archive  archive.Archive
	Known    KnownUsers   // how SFTPGo takes each user, across restarts; this process only when nil
	MaxSize  int64        // as the hook's; 50 MiB when zero
	MaxFiles int          // files handled per user and sweep; 100 when zero
	MaxTries int          // sweeps a file recorded is not moved before it is left alone; 3 when zero
	Log      *slog.Logger // where each file left in /in is reported
	Now      func() time.Time

	mu    sync.Mutex
	tries map[string]map[string]tries // user -> file -> its failed sweeps
	waits map[string]time.Time        // user -> when the intake may take its files again
	stale map[string]map[string]bool  // user -> files under a temporary name reported already
	// ahead is when the files whose modification time is still to come were first seen: a client
	// that keeps the times of its files, with its clock ahead, must not hide them from the sweep.
	ahead map[string]map[string]time.Time
	calls callState
}

// SweepIntake is the Intake of the sweeper, which also looks for the files the hook recorded.
type SweepIntake interface {
	Intake
	// Recorded returns the id of the message the api received for the same file (its user, its
	// path and its content) at or after since, "" when there is none. An error says nothing of
	// whether there is one.
	Recorded(ctx context.Context, u Upload, since time.Time) (messageID string, err error)
}

const (
	// askedBack is how far back the sweeper asks the api whether it has a file: over a weekend of
	// connectors stopped. askTimeout is how long it waits for the answer.
	askedBack  = 72 * time.Hour
	askTimeout = 10 * time.Second
	// noteTimeout bounds a read or a write of what is known of the users: a database that does not
	// answer must not hold the sweep, and its lease.
	noteTimeout = 5 * time.Second
	// refusalPause is how long after a refused call the sweeper calls again as a user SFTPGo is
	// not known to accept: over the 10 minutes the defender counts for. SFTPGo v2.8.0 scores a
	// user it does not have twice, 6 in all, of the 10 that ban an address (compose.yaml).
	refusalPause = 11 * time.Minute
	// banPause is how long the sweeper stays away once it is banned, doubled up to maxBanPause
	// each time it still is: over the 30 minutes of a ban, and the 15 that each call adds to it.
	banPause    = time.Hour
	maxBanPause = 24 * time.Hour
)

// callState is what the sweeper knows of how SFTPGo takes its calls.
type callState struct {
	accepted map[string]bool      // users SFTPGo let it act as, the last time
	refused  map[string]time.Time // users SFTPGo refused, and when last
	said     map[string]bool      // those of them this process logged
	last     time.Time            // the last refusal, of any user
	paused   time.Time            // no call at all before
	banned   time.Duration        // the last wait for the end of a ban, 0 when not banned
	recalled bool                 // what the runs before learnt was read
}

func (c *callState) accept(user string) {
	if c.accepted == nil {
		c.accepted = map[string]bool{}
	}
	c.accepted[user] = true
	delete(c.refused, user)
	delete(c.said, user)
}

func (c *callState) refuse(user string, at time.Time) {
	if c.refused == nil {
		c.refused = map[string]time.Time{}
	}
	c.refused[user] = at
	delete(c.accepted, user)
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
	// Unswept is how many users the sweep could not look at, SFTPGo refusing it: a file a failed
	// hook call left in their in folder stays there.
	Unswept int
}

// Sweep looks at the in folder of every user once. The error joins what failed; the files
// that did not fail are handled whatever happened to the others. A user SFTPGo refuses is
// logged once and counted in the report, not an error.
func (s *Sweeper) Sweep(ctx context.Context) (SweepReport, error) {
	var report SweepReport
	var errs []error
	s.recall(ctx)
	for _, user := range s.turns() {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		if !s.mayCall(user) {
			continue
		}
		err := s.sweepUser(ctx, user, &report)
		if s.refusedAs(user, err) {
			s.note(ctx, user, false)
			continue
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("user %q: %w", user, err))
		}
		var refused *intake.StatusError
		if errors.As(err, &refused) && refused.StatusCode == http.StatusUnauthorized {
			break // the token: the same for every user, whose files are not downloaded for nothing
		}
	}
	report.Unswept = s.unswept()
	return report, errors.Join(errs...)
}

func (s *Sweeper) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// recall reads, at the first sweep, what the runs before learnt: the users SFTPGo accepted are
// swept at once, and the pause after the last refusal holds across the restart. Without the
// database, it is read at a later sweep, and the sweep goes on with what this process knows.
func (s *Sweeper) recall(ctx context.Context) {
	s.mu.Lock()
	recalled := s.calls.recalled
	s.mu.Unlock()
	if s.Known == nil || recalled {
		return
	}
	readCtx, cancel := context.WithTimeout(ctx, noteTimeout)
	defer cancel()
	known, err := s.Known.Known(readCtx)
	if err != nil {
		obs.LogWarn(ctx, s.Log, "could not read which users the SFTP gateway accepts: read again at the next sweep", err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	c := &s.calls
	c.recalled = true
	for user, k := range known { // the refusals of users no longer configured count for the pause too
		if !k.Accepted && k.At.After(c.last) {
			c.last = k.At
		}
		if _, now := c.refused[user]; now || c.accepted[user] {
			continue // learnt by this process since
		}
		if k.Accepted {
			c.accept(user)
		} else {
			c.refuse(user, k.At)
		}
	}
}

// note keeps how SFTPGo took the calls as user for the next runs.
func (s *Sweeper) note(ctx context.Context, user string, accepted bool) {
	if s.Known == nil {
		return
	}
	noteCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), noteTimeout)
	defer cancel()
	if err := s.Known.Note(noteCtx, user, accepted); err != nil {
		obs.LogWarn(ctx, s.Log, "could not keep how the SFTP gateway takes a user: the sweeper learns it again after a restart", err, "user", user)
	}
}

// turns is the order of a sweep: the users SFTPGo accepts, those it was not asked about yet, then
// those it refused, the one refused the longest ago first.
func (s *Sweeper) turns() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	rank := func(user string) int64 {
		if s.calls.accepted[user] {
			return -1
		}
		if at, ok := s.calls.refused[user]; ok {
			return at.UnixNano()
		}
		return 0
	}
	users := slices.Clone(s.Users)
	slices.SortStableFunc(users, func(a, b string) int { return gocmp.Compare(rank(a), rank(b)) })
	return users
}

// mayCall reports whether the sweeper may call SFTPGo as user now.
func (s *Sweeper) mayCall(user string) bool {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if now.Before(s.calls.paused) {
		return false
	}
	return s.calls.accepted[user] || s.calls.last.IsZero() || now.Sub(s.calls.last) >= refusalPause
}

// acceptedAs notes that SFTPGo let the sweeper act as user.
func (s *Sweeper) acceptedAs(ctx context.Context, user string) {
	s.mu.Lock()
	c := &s.calls
	_, refused := c.refused[user]
	known := c.accepted[user]
	c.accept(user)
	c.banned = 0
	s.mu.Unlock()
	if refused {
		s.Log.Info("the SFTP gateway lets the sweeper look at the user again", "user", user)
	}
	if !known {
		s.note(ctx, user, true)
	}
}

// refusedAs notes a refusal of SFTPGo in err, the error of the calls made as user, and says what
// the operator must know of it, once. It reports whether err is said already: the user is refused.
func (s *Sweeper) refusedAs(user string, err error) bool {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	c := &s.calls
	switch refusalOf(err) {
	case addressBanned:
		if c.banned == 0 {
			s.Log.Error("the SFTP gateway has banned the connectors' address: no upload left in an in folder is sent again until the ban ends; see docs/sftp-gateway.md to lift it or to put the address on the safe list",
				"errorCode", "SFTPGO_ADDRESS_BANNED")
		}
		c.banned = min(max(2*c.banned, banPause), maxBanPause)
		c.paused = now.Add(c.banned)
		return false
	case keyRefused: // the same for every user
		c.last, c.paused = now, now.Add(refusalPause)
		return false
	case userRefused:
		if !c.said[user] {
			if c.said == nil {
				c.said = map[string]bool{}
			}
			c.said[user] = true
			s.Log.Warn("the SFTP gateway refuses the sweeper as this user, so an upload left in its in folder is not sent again: SFTPGo does not have the user, or the user does not let an API key act as it (allow_api_key_auth)",
				"user", user, "errorCode", "SFTPGO_USER_REFUSED")
		}
		if now.Sub(c.last) < refusalPause && !c.last.IsZero() {
			c.paused = now.Add(refusalPause) // the second one: a third could ban the address
		}
		c.refuse(user, now)
		c.last = now
		return true
	}
	return false
}

// unswept counts the users the sweeper cannot look at now.
func (s *Sweeper) unswept() int {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if now.Before(s.calls.paused) {
		return len(s.Users)
	}
	n := 0
	for _, user := range s.Users {
		if !s.calls.accepted[user] {
			n++
		}
	}
	return n
}

// Errors of one file that are not failures: it is looked at again on the next sweep.
var (
	errGone    = errors.New("the file is no longer there")
	errChanged = errors.New("the file changed since it was listed: still being written")
)

// errReplaced is a name that holds another upload than the one listed: the next sweep takes it.
var errReplaced = errors.New("replaced by another upload since it was listed")

// errNotMoved is a file the intake answered for (recorded, or refused for good) that could not
// be moved out of /in: that, and only that, repeats by itself at every sweep.
var errNotMoved = errors.New("not moved out of the in folder")

func (s *Sweeper) sweepUser(ctx context.Context, user string, report *SweepReport) error {
	entries, err := s.API.List(ctx, user, InDir)
	var status *StatusError
	if errors.As(err, &status) && status.Status == 404 {
		s.acceptedAs(ctx, user)
		return nil // no in folder yet: nothing was uploaded
	}
	if err != nil {
		return err
	}
	s.acceptedAs(ctx, user)
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Name, b.Name) })
	dirs := map[string]bool{}
	for _, e := range entries {
		if e.Dir() {
			dirs[path.Join(InDir, e.Name)] = true
		}
	}
	now := s.now
	after := cmp(s.After, 10*time.Minute)
	maxFiles, maxTries := cmp(s.MaxFiles, 100), cmp(s.MaxTries, 3)

	s.mu.Lock()
	previous, wait, reported, seen := s.tries[user], s.waits[user], s.stale[user], s.ahead[user]
	s.mu.Unlock()
	// The age of a file is the time since it was written, or since it was first seen when that
	// time is still to come.
	ahead := map[string]time.Time{}
	age := func(e Entry, id string) time.Duration {
		if !e.LastModified.After(now()) {
			return now().Sub(e.LastModified)
		}
		first, ok := seen[id]
		if !ok {
			first = now()
		}
		ahead[id] = first
		return now().Sub(first)
	}
	// Files under a temporary name for more than StaleTemporary, reported once each: the others
	// of the listing are forgotten.
	stale := map[string]bool{}
	for _, e := range entries {
		if !e.Regular() || !Temporary(e.Name) || CheckName(e.Name) != nil ||
			now().Sub(e.LastModified) < StaleTemporary {
			continue
		}
		id := e.Name + "\x00" + strconv.FormatInt(e.Size, 10) + "\x00" + e.LastModified.String()
		if !reported[id] {
			s.sayOf(user, e.Name)(slog.LevelWarn, "a file has kept a temporary name in the in folder for more than a day, so it is not recorded: the client did not rename it, or its name is one Libredi takes for a temporary one; a person must look",
				"ageHours", int(now().Sub(e.LastModified).Hours()))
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
		if !e.Regular() || Temporary(e.Name) || CheckName(e.Name) != nil {
			continue
		}
		id := e.Name + "\x00" + strconv.FormatInt(e.Size, 10) + "\x00" + e.LastModified.String()
		if age(e, id) < after {
			continue
		}
		if t, ok := previous[id]; ok {
			failures[id] = t // kept as it is unless this sweep gets to the file
		}
		files = append(files, file{e, id, previous[id]})
	}
	slices.SortStableFunc(files, func(a, b file) int { return a.t.failed - b.t.failed })
	s.mu.Lock()
	if s.ahead == nil {
		s.ahead = map[string]map[string]time.Time{}
	}
	s.ahead[user] = ahead
	s.mu.Unlock()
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
		if refusalOf(err) != notRefused {
			// SFTPGo's refusal, not the file's failure: the next files would get it too, and each
			// call would count against the address of the connectors.
			report.Failed++
			errs = append(errs, err)
			break
		}
		switch {
		case errors.Is(err, errGone), errors.Is(err, errChanged):
			s.sayOf(user, e.Name)(slog.LevelWarn, "an upload left in the in folder was not taken",
				"reason", err.Error())
			t.failed++ // the files that can be taken go first at the next sweep
			failures[id] = t
		case err != nil:
			report.Failed++
			t.failed++
			if errors.Is(err, errNotMoved) {
				t.notMoved++
			}
			failures[id] = t
			errs = append(errs, err)
			if t.notMoved == maxTries {
				s.sayOf(user, e.Name)(slog.LevelError, "an upload left in the in folder cannot be moved out of it: left alone until a restart, a person must look",
					"tries", t.failed)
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
	say := s.sayOf(user, e.Name, "ageSeconds", int(now.Sub(e.LastModified).Seconds()))
	if failed == 0 {
		say(slog.LevelError, "an upload was left in the in folder, its hook call having failed: sending it again")
	} else {
		say(slog.LevelWarn, "an upload left in the in folder is still not recorded: trying again", "tries", failed)
	}
	limit := cmp(s.MaxSize, 50<<20)
	if e.Size > limit {
		return true, s.setAside(ctx, user, e, now, dirs, say, "larger than the intake accepts")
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
		IdempotencyKey: uploadKey(user, file, string(ref), leftSince(e.LastModified))}
	// A message of this file, received since it was written: the hook did record it, or a sweep
	// that could not move it. A client that keeps the times of its files gives one written months
	// ago: the question goes back askedBack at most, as the api reads every message since. Without
	// the answer, the file is recorded: a duplicate at worst, where waiting for it could be for ever.
	since := e.LastModified
	if oldest := now.Add(-askedBack); since.Before(oldest) {
		since = oldest
	}
	askCtx, cancel := context.WithTimeout(ctx, askTimeout)
	id, err := s.Intake.Recorded(askCtx, u, since)
	cancel()
	if err != nil && !errors.Is(err, ErrUnnamedUser) {
		say(slog.LevelWarn, "the api does not say whether it has the file already: recording it", obs.ErrorFields(err)...)
		id, err = "", nil
	}
	earlier := id != ""
	if err == nil && !earlier {
		id, err = s.Intake.Receive(ctx, u)
	}
	switch {
	case errors.Is(err, ErrUnnamedUser):
		return false, retry.Later(err) // the configuration's: the files stay until the user is named
	case errors.Is(err, ErrRejected):
		return true, s.setAside(ctx, user, e, now, dirs, say, "refused by the intake")
	case err != nil:
		return false, err
	}
	// Recorded: a failed move leaves the file for the next sweep, which gets the same message.
	switch err := s.moveTo(ctx, user, e, ProcessedDir, now, dirs); {
	case errors.Is(err, errReplaced):
		say(slog.LevelInfo, "another upload replaced the one just recorded: it is left for the next sweep", "messageId", id)
		return false, nil
	case err != nil:
		return false, fmt.Errorf("recorded as message %s, then %w: %w", id, errNotMoved, err)
	}
	if earlier {
		say(slog.LevelInfo, "an upload left in the in folder was recorded already: no new message", "messageId", id)
	} else {
		say(slog.LevelInfo, "an upload left in the in folder is recorded", "messageId", id)
	}
	return false, nil
}

// saying logs a line about one file.
type saying func(level slog.Level, msg string, args ...any)

// sayOf logs lines about a file of user. Its name is the partner's: it goes at the debug level only,
// in a line of its own (ADR 14), as the pollers do.
func (s *Sweeper) sayOf(user, name string, with ...any) saying {
	return func(level slog.Level, msg string, args ...any) {
		args = append(append([]any{"user", user}, with...), args...)
		s.Log.Log(context.Background(), level, msg, args...)
		s.Log.Debug(msg, append(args, "file", path.Join(InDir, name))...)
	}
}

func (s *Sweeper) setAside(ctx context.Context, user string, e Entry, now time.Time, dirs map[string]bool, say saying, why string) error {
	switch err := s.moveTo(ctx, user, e, RejectedDir, now, dirs); {
	case errors.Is(err, errReplaced):
		return errChanged // the next sweep looks at the upload that replaced it
	case err != nil:
		return fmt.Errorf("%s, then %w: %w", why, errNotMoved, err)
	}
	say(slog.LevelError, "an upload left in the in folder is set aside in "+RejectedDir, "reason", why)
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
	// The next upload of the same name may have replaced the file while the intake answered: moved
	// unread, it would be lost (#682).
	var status *StatusError
	modified, err := s.API.Modified(ctx, user, path.Join(InDir, e.Name))
	switch {
	case errors.As(err, &status) && status.Status == 404:
		return nil
	case err != nil:
		return err
	case !modified.IsZero() && modified.Unix() != e.LastModified.Unix():
		return errReplaced
	}
	err = s.API.Move(ctx, user, path.Join(InDir, e.Name), path.Join(dir, strconv.FormatInt(now.UnixNano(), 10)+"-"+shortName(e.Name)))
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
