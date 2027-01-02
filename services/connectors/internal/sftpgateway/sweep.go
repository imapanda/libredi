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

// Folders of a user's in folder, the same as the rules' (infra/sftpgo/upload-rule.json).
const (
	InDir        = "/in"
	ProcessedDir = "/in/.processed"
	// WaitingDir holds the files whose hook call failed, which the rules move there at once, each
	// under "<time of SFTPGo's event, in nanoseconds>-<name>": the next file of the same name then
	// replaces none of them in /in (#661), and their hook calls can be made again with the same key.
	WaitingDir  = "/in/.waiting"
	RejectedDir = "/in/.rejected" // files the intake refuses for good, set aside for a person
)

// Sweeper sends again the files of a user whose hook call failed (#421). The rule of
// SFTPGo posts each upload to the Hook once; on any answer but 2xx (the api or the
// connectors restarting, PostgreSQL unavailable, a call slower than SFTPGo's timeout) it
// moves the file to /in/.waiting, and the sweeper, which lists that folder, sends it through the
// same steps as the hook: the archive, then the intake, with the key the hook gave it, so that an
// upload the hook did record gets no second message.
//
// A file can also stay in /in: with the rules loaded before /in/.waiting was added, or when SFTPGo
// stopped before it called the hook or moved the file. Nothing but its age says that the hook is
// done with it, so the sweeper takes it once it is older than After, and asks the api first
// whether it has it.
//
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
// banned address is refused for every user, longer at each call (#646). With an account of its own
// (API.Account), the sweeper makes no call SFTPGo refuses because of a partner's user. Without one,
// it calls as a user SFTPGo refused (not created yet, removed, without allow_api_key_auth) one at a
// time, refusalPause apart. It makes no call at all for a while once its key or its account is
// refused, or its address banned.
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
	stale map[string]map[string]bool  // user -> what a person must look at, reported already
	// ahead is when the files whose modification time is still to come were first seen: a client
	// that keeps the times of its files, with its clock ahead, must not hide them from the sweep.
	ahead   map[string]map[string]time.Time
	calls   callState
	folders Folders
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
	full     bool                 // the gateway took no connection: no other call in this sweep
	absent   map[string]bool      // users without an in folder, reported already (API.Account only)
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
	Failed   int // files left where they are for the next sweep
	// Unswept is how many users the sweep could not look at, SFTPGo refusing it or the user having no
	// in folder there: a file whose hook call failed stays where it is.
	Unswept int
}

// Folders is what the last sweep found in the in folders, whatever it did with it.
type Folders struct {
	// Listed counts the users whose in folder SFTPGo told of: none, when it does not answer.
	Listed int
	// Left counts the files that have stayed there for more than a day (StaleTemporary), whatever
	// keeps them: a temporary name, a name that is refused, the partner's quota, a move that fails.
	// A person must look at them.
	Left int
}

// Folders says what the last sweep found.
func (s *Sweeper) Folders() Folders {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.folders
}

// Sweep looks at the in folder of every user once. The error joins what failed; the files
// that did not fail are handled whatever happened to the others. A user SFTPGo refuses is
// logged once and counted in the report, not an error; neither is a user the intake asked to
// wait, whose files wait for the time it gave.
func (s *Sweeper) Sweep(ctx context.Context) (SweepReport, error) {
	var report SweepReport
	var errs []error
	s.mu.Lock()
	s.calls.full = false
	s.folders = Folders{}
	s.mu.Unlock()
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
	if s.calls.full || now.Before(s.calls.paused) {
		return false
	}
	return s.calls.accepted[user] || s.calls.last.IsZero() || now.Sub(s.calls.last) >= refusalPause
}

// acceptedAs notes that SFTPGo let the sweeper act as user.
func (s *Sweeper) acceptedAs(ctx context.Context, user string) {
	s.mu.Lock()
	c := &s.calls
	_, refused := c.refused[user]
	known, absent := c.accepted[user], c.absent[user]
	c.accept(user)
	delete(c.absent, user)
	c.banned = 0
	s.mu.Unlock()
	if refused {
		s.Log.Info("the SFTP gateway lets the sweeper look at the user again", "user", user)
	}
	if absent {
		s.Log.Info("the user has an in folder in the SFTP gateway now: the sweeper looks at it", "user", user)
	}
	if !known {
		s.note(ctx, user, true)
	}
}

// noFolder notes that the sweeper's account finds no in folder of user, and says it once: the user
// is not made yet, or its home folder is not the one the account looks at.
func (s *Sweeper) noFolder(user string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := &s.calls
	delete(c.accepted, user)
	if c.absent[user] {
		return
	}
	if c.absent == nil {
		c.absent = map[string]bool{}
	}
	c.absent[user] = true
	s.Log.Warn("the SFTP gateway has no in folder of this user for the sweeper, so an upload whose hook call fails is not sent again: the user is not created yet, or its home folder is not in the home folder of the sweeper's account under the user's name",
		"user", user, "errorCode", "SFTPGO_NO_IN_FOLDER")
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
	case keyRefused, accountRefused: // the same for every user
		c.last, c.paused = now, now.Add(refusalPause)
		return false
	case gatewayFull: // the same for every user, for now
		c.full = true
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
	if s.calls.full || now.Before(s.calls.paused) {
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

// left is a file of a user that no hook call recorded.
type left struct {
	Entry
	dir string // where it is: InDir or WaitingDir
	// upload is the name the client gave it, and when what tells this upload from another of the
	// same name and content (uploadKey).
	upload, when string
	// hooked is true when upload and when are those of the hook call that failed.
	hooked bool
	at     time.Time // when it was uploaded
	id     string    // what tells it from any other file of the user, from one sweep to the next
	tries
}

func (l left) path() string { return path.Join(l.dir, l.Name) }

// leftIn is an entry of InDir or WaitingDir as a file the hook did not record.
func leftIn(dir string, e Entry) left {
	l := left{Entry: e, dir: dir, upload: e.Name, when: leftSince(e.LastModified), at: e.LastModified,
		id: dir + "/" + e.Name + "\x00" + strconv.FormatInt(e.Size, 10) + "\x00" + e.LastModified.String()}
	if dir != WaitingDir {
		return l
	}
	stamp, name, _ := strings.Cut(e.Name, "-")
	if nanoseconds, err := strconv.ParseUint(stamp, 10, 63); err == nil && name != "" {
		l.upload, l.when, l.hooked, l.at = name, eventAt(nanoseconds), true, time.Unix(0, int64(nanoseconds))
	}
	return l
}

// list returns the files and the folders of the in folder of user, those of WaitingDir included.
// found is false when the user has no in folder.
func (s *Sweeper) list(ctx context.Context, user string) (files []left, folders map[string]bool, found bool, err error) {
	folders = map[string]bool{}
	for _, dir := range []string{InDir, WaitingDir} {
		if dir == WaitingDir && !folders[WaitingDir] {
			break
		}
		entries, err := s.API.List(ctx, user, dir)
		var status *StatusError
		if dir == InDir && errors.As(err, &status) && status.Status == 404 {
			return nil, nil, false, nil
		}
		if err != nil {
			return nil, nil, false, err
		}
		for _, e := range entries {
			switch {
			case e.Dir():
				folders[path.Join(dir, e.Name)] = true
			case e.Regular():
				files = append(files, leftIn(dir, e))
			}
		}
	}
	return files, folders, true, nil
}

// report logs what a person must look at in the in folder of user, once each: a file whose name the
// sweeper cannot send, one under a temporary name for more than StaleTemporary, and a folder that is
// not of the rules, since no rule and no sweep looks into it.
func (s *Sweeper) report(user string, files []left, folders map[string]bool) {
	s.mu.Lock()
	reported := s.stale[user]
	s.mu.Unlock()
	seen := map[string]bool{} // what is no longer there is forgotten
	for _, f := range files {
		age := s.now().Sub(f.LastModified)
		named := CheckName(f.Name) == nil
		if named && (!Temporary(f.upload) || age < StaleTemporary) {
			continue
		}
		switch {
		case reported[f.id]:
		case !named:
			s.sayOf(user, strconv.QuoteToASCII(f.path()))(slog.LevelError, "a file of the in folder whose name the sweeper cannot send: a control character, or one SFTPGo's listing does not give as it is; a person must rename it on the gateway",
				"errorCode", "SFTPGO_FILE_NAME")
		default:
			s.sayOf(user, f.path())(slog.LevelWarn, "a file has kept a temporary name in the in folder for more than a day, so it is not recorded: the client did not rename it, or its name is one Libredi takes for a temporary one; a person must look",
				"ageHours", int(age.Hours()))
		}
		seen[f.id] = true
	}
	for folder := range folders {
		if folder == ProcessedDir || folder == WaitingDir || folder == RejectedDir {
			continue
		}
		if !reported[folder] {
			s.sayOf(user, folder)(slog.LevelWarn, "a folder in the in folder: files are taken from the in folder itself only, so those the client puts in this one are not recorded; a person must look")
		}
		seen[folder] = true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stale == nil {
		s.stale = map[string]map[string]bool{}
	}
	s.stale[user] = seen
}

// found counts a folder that SFTPGo told of, and the files that have stayed in it.
func (s *Sweeper) found(files []left) {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.folders.Listed++
	for _, f := range files {
		// A hidden file is SFTPGo's own: an upload in progress.
		if !strings.HasPrefix(f.Name, ".") && now.Sub(f.at) >= StaleTemporary {
			s.folders.Left++
		}
	}
}

func (s *Sweeper) sweepUser(ctx context.Context, user string, report *SweepReport) error {
	listed, folders, found, err := s.list(ctx, user)
	if err != nil {
		return err
	}
	s.found(listed)
	if !found && s.API.Account != "" {
		s.noFolder(user)
		return nil
	}
	s.acceptedAs(ctx, user)
	s.report(user, listed, folders)
	now := s.now
	after := cmp(s.After, 10*time.Minute)
	maxFiles, maxTries := cmp(s.MaxFiles, 100), cmp(s.MaxTries, 3)

	s.mu.Lock()
	previous, wait, seen := s.tries[user], s.waits[user], s.ahead[user]
	s.mu.Unlock()
	if now().Before(wait) {
		return nil // the intake asked to wait: nothing is downloaded again before
	}
	// The files to send again: hidden files are SFTPGo's own (uploads in progress), and a client's
	// temporary name is a file it has not renamed yet, still incomplete (Temporary). Those that
	// failed least go first, so that files failing sweep after sweep do not take the MaxFiles places
	// of the others; then the oldest, as the partner sent them.
	var files []left
	failures := map[string]tries{} // the files of this listing that failed: the others are forgotten
	// The age of a file is the time since it was written, or since it was first seen when that
	// time is still to come.
	ahead := map[string]time.Time{}
	age := func(f left) time.Duration {
		if !f.LastModified.After(now()) {
			return now().Sub(f.LastModified)
		}
		first, ok := seen[f.id]
		if !ok {
			first = now()
		}
		ahead[f.id] = first
		return now().Sub(first)
	}
	for _, f := range listed {
		if CheckName(f.Name) != nil || Temporary(f.upload) || f.dir == InDir && age(f) < after {
			continue
		}
		if t, ok := previous[f.id]; ok {
			f.tries = t
			failures[f.id] = t // kept as it is unless this sweep gets to the file
		}
		files = append(files, f)
	}
	slices.SortFunc(files, func(a, b left) int {
		return gocmp.Or(gocmp.Compare(a.failed, b.failed), a.at.Compare(b.at), strings.Compare(a.upload, b.upload))
	})
	s.mu.Lock()
	if s.ahead == nil {
		s.ahead = map[string]map[string]time.Time{}
	}
	s.ahead[user] = ahead
	s.mu.Unlock()
	var errs []error
	handled := 0
	for _, f := range files {
		t := f.tries
		if t.notMoved >= maxTries {
			continue // left alone: logged when it was given up
		}
		if handled == maxFiles || ctx.Err() != nil {
			break // the next sweep takes the others
		}
		handled++
		rejected, err := s.resend(ctx, user, f, now(), folders)
		if later, ok := retry.AfterOf(err); ok {
			// The intake unavailable, or the partner's quota (#480, 429): not the file's failure,
			// and the user's next files would get the same. They wait for the next sweep, or for
			// the time the intake gave.
			report.Failed++
			t.failed++ // logged as a warning from now on
			failures[f.id] = t
			if later == 0 {
				errs = append(errs, err)
			} else {
				// This user's wait, kept and logged here: in the sweep's error, it would be taken for
				// the wait of every user.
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
			s.sayOf(user, f.path())(slog.LevelWarn, "an upload left in the in folder was not taken", "reason", err.Error())
			t.failed++ // the files that can be taken go first at the next sweep
			failures[f.id] = t
		case err != nil:
			report.Failed++
			t.failed++
			if errors.Is(err, errNotMoved) {
				t.notMoved++
			}
			failures[f.id] = t
			errs = append(errs, err)
			if t.notMoved == maxTries {
				s.sayOf(user, f.path())(slog.LevelError, "an upload left in the in folder cannot be moved out of it: left alone until a restart, a person must look",
					"tries", t.failed)
			}
		case rejected:
			report.Rejected++
			delete(failures, f.id)
		default:
			report.Recorded++
			delete(failures, f.id)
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

// resend handles one file the hook did not record. rejected is true when it was set aside. The
// first time a file is found in /in is an error in the logs: its hook call failed, and its rule did
// not move it to WaitingDir. In WaitingDir, and the next times, it is a warning.
func (s *Sweeper) resend(ctx context.Context, user string, f left, now time.Time, folders map[string]bool) (rejected bool, err error) {
	say := s.sayOf(user, f.path(), "ageSeconds", int(now.Sub(f.at).Seconds()))
	switch {
	case f.failed > 0:
		say(slog.LevelWarn, "an upload left in the in folder is still not recorded: trying again", "tries", f.failed)
	case f.dir == WaitingDir:
		say(slog.LevelWarn, "an upload was left in the in folder, its hook call having failed: sending it again")
	default:
		say(slog.LevelError, "an upload was left in the in folder, its hook call having failed: sending it again")
	}
	limit := cmp(s.MaxSize, 50<<20)
	if f.Size > limit {
		return true, s.setAside(ctx, user, f, now, folders, say, "larger than the intake accepts")
	}
	// Streamed from SFTPGo to the archive, never more than the size listed: the sweeper holds a
	// few kilobytes of a file, and a file that grew is left for a later sweep.
	body, err := s.API.Open(ctx, user, f.path())
	var status *StatusError
	switch {
	case errors.As(err, &status) && status.Status == 404:
		return false, errGone // moved meanwhile, or a name SFTPGo's listing could not render
	case err != nil:
		return false, err
	}
	ref, size, err := s.Archive.Put(ctx, archive.Exactly(body, f.Size))
	_ = body.Close()
	switch {
	case errors.Is(err, archive.ErrTooLarge), errors.Is(err, io.ErrUnexpectedEOF):
		return false, errChanged // not the size listed: still being written, and nothing stored
	case errors.Is(err, archive.ErrUnavailable):
		return false, retry.Later(err) // the archive's failure: the user's other files would get it too
	case err != nil:
		return false, err
	case size != f.Size:
		return false, errChanged
	}
	upload := path.Join(InDir, f.upload)
	u := Upload{User: user, Path: upload, FileName: f.upload, Ref: ref, Size: size,
		IdempotencyKey: uploadKey(user, upload, string(ref), f.when)}
	id, earlier, err := s.record(ctx, u, f, say)
	switch {
	case errors.Is(err, ErrUnnamedUser):
		return false, retry.Later(err) // the configuration's: the files stay until the user is named
	case errors.Is(err, ErrRejected):
		return true, s.setAside(ctx, user, f, now, folders, say, "refused by the intake")
	case err != nil:
		return false, err
	}
	// Recorded: a failed move leaves the file for the next sweep, which gets the same message.
	switch err := s.moveTo(ctx, user, f, ProcessedDir, now, folders); {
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

// record gives u its message: a new one, or the one the api has for it already (earlier).
func (s *Sweeper) record(ctx context.Context, u Upload, f left, say saying) (id string, earlier bool, err error) {
	if f.hooked {
		id, err = s.Intake.Receive(ctx, u) // the hook's own key: the api knows the upload if the hook recorded it
		return id, false, err
	}
	// A message of this file, received since it was written: the hook did record it, or a sweep
	// that could not move it. A client that keeps the times of its files gives one written months
	// ago: the question goes back askedBack at most, as the api reads every message since. Without
	// the answer, the file is recorded: a duplicate at worst, where waiting for it could be for ever.
	since := f.LastModified
	if oldest := s.now().Add(-askedBack); since.Before(oldest) {
		since = oldest
	}
	askCtx, cancel := context.WithTimeout(ctx, askTimeout)
	id, err = s.Intake.Recorded(askCtx, u, since)
	cancel()
	switch {
	case errors.Is(err, ErrUnnamedUser):
		return "", false, err
	case err != nil:
		say(slog.LevelWarn, "the api does not say whether it has the file already: recording it", obs.ErrorFields(err)...)
	case id != "":
		return id, true, nil
	}
	id, err = s.Intake.Receive(ctx, u)
	return id, false, err
}

// saying logs a line about one file.
type saying func(level slog.Level, msg string, args ...any)

// sayOf logs lines about a file of user. Its name is the partner's: it goes at the debug level only,
// in a line of its own (ADR 14), as the pollers do.
func (s *Sweeper) sayOf(user, file string, with ...any) saying {
	return func(level slog.Level, msg string, args ...any) {
		args = append(append([]any{"user", user}, with...), args...)
		s.Log.Log(context.Background(), level, msg, args...)
		s.Log.Debug(msg, append(args, "file", file)...)
	}
}

func (s *Sweeper) setAside(ctx context.Context, user string, f left, now time.Time, folders map[string]bool, say saying, why string) error {
	switch err := s.moveTo(ctx, user, f, RejectedDir, now, folders); {
	case errors.Is(err, errReplaced):
		return errChanged // the next sweep looks at the upload that replaced it
	case err != nil:
		return fmt.Errorf("%s, then %w: %w", why, errNotMoved, err)
	}
	say(slog.LevelError, "an upload left in the in folder is set aside in "+RejectedDir, "reason", why)
	return nil
}

// moveTo moves a file to dir under a unique name, as the rule does: "<unix nanoseconds>-<name>",
// the name shortened when it is long; one the rule named so keeps its name. A file already gone (the
// rule moved it meanwhile, its hook call having succeeded after all, or another replica's sweep)
// counts as moved.
func (s *Sweeper) moveTo(ctx context.Context, user string, f left, dir string, now time.Time, folders map[string]bool) error {
	if !folders[dir] {
		if err := s.API.Mkdir(ctx, user, dir); err != nil {
			// SFTPGo answers 500 for a folder that exists: a rule can have made it since the listing.
			if made, _ := s.has(ctx, user, dir); !made {
				return err
			}
		}
		folders[dir] = true
	}
	var status *StatusError
	name := f.Name
	if !f.hooked {
		// The next upload of the same name may have replaced the file while the intake answered:
		// moved unread, it would be lost (#682). The rule gives those of WaitingDir a name each.
		modified, err := s.API.Modified(ctx, user, f.path())
		switch {
		case errors.As(err, &status) && status.Status == 404:
			return nil
		case err != nil:
			return err
		case !modified.IsZero() && modified.Unix() != f.LastModified.Unix():
			return errReplaced
		}
		name = strconv.FormatInt(now.UnixNano(), 10) + "-" + shortName(name)
	}
	err := s.API.Move(ctx, user, f.path(), path.Join(dir, name))
	if errors.As(err, &status) && status.Status == 404 {
		if there, listErr := s.has(ctx, user, f.path()); listErr != nil || there {
			delete(folders, dir) // the folder it goes to is what is missing: made again next time
			return err
		}
		return nil
	}
	return err
}

// has reports whether user has a file or a folder at a path.
func (s *Sweeper) has(ctx context.Context, user, file string) (bool, error) {
	entries, err := s.API.List(ctx, user, path.Dir(file))
	return slices.ContainsFunc(entries, func(e Entry) bool { return e.Name == path.Base(file) }), err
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

// CheckName accepts a plain file name of SFTPGo's listing: no separator, none of the characters the
// hook refuses, and none that the listing could not write (invalid UTF-8, given as U+FFFD).
func CheckName(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00\r\n") || !utf8.ValidString(name) ||
		strings.ContainsRune(name, utf8.RuneError) {
		return fmt.Errorf("invalid file name %q", name)
	}
	return nil
}
