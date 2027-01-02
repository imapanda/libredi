package sftpgateway

import (
	gocmp "cmp"
	"container/heap"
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
//
// A sweep lists each user once, and sends its oldest files, MaxFiles at most. The users take turns,
// filesPerTurn files at a time, a few users at once, so that the many files of one partner, after an
// outage, do not make another's only one wait; the files of one user go one after the other, in their
// order, one that fails by itself being passed by the others. A sweep that left files it could have
// sent says so (More), for its caller to Continue at once with the users that have them, each with a
// larger share: a folder of a million files is listed some twenty times, not a thousand. When the
// intake, the archive or SFTPGo fails for the files of several users in a row, the sweep ends there:
// the other users would get the same, each after its timeout.
type Sweeper struct {
	API      *API
	Users    []string
	After    time.Duration // a file this old was not handled by the hook; 10 min when zero
	Intake   SweepIntake
	Archive  archive.Archive
	Known    KnownUsers // how SFTPGo takes each user, across restarts; this process only when nil
	MaxSize  int64      // as the hook's; 50 MiB when zero
	MaxFiles int        // files of a user a sweep holds; the share of each of heldAtOnce when zero
	Parallel int        // users whose files are sent at once, with an Account; 4 when zero
	// PerMinute is how many requests the sweeper makes to the api in a minute, 600 when zero: the api
	// takes 1,200 of a token, and after an outage the files that come must not be refused for those that
	// wait.
	PerMinute int
	MaxTries  int          // sweeps a file recorded is not moved before it is left alone; 3 when zero
	Log       *slog.Logger // where each file left in /in is reported
	Now       func() time.Time

	mu    sync.Mutex
	tries map[string]map[string]tries // user -> file -> its failed sweeps
	waits map[string]time.Time        // user -> when the intake may take its files again
	stale map[string]map[string]bool  // user -> what a person must look at, reported already
	// ahead is when the files whose modification time is still to come were first seen: a client
	// that keeps the times of its files, with its clock ahead, must not hide them from the sweep. And
	// when those under a client's temporary name were, whose time can be that of the client's own file.
	ahead   map[string]map[string]time.Time
	backlog map[string]backlog // user -> what its last listing left to send
	more    []string           // the users the last sweep left files of: Continue takes them up
	failed  map[string]bool    // the users whose last sweep ended with an error: they go last
	calls   callState
	gave    gaveIDs
	pace    pace
	folders Folders
}

// pace spreads requests over each minute, after a burst of paceBurst.
type pace struct {
	mu   sync.Mutex
	next time.Time // of the request that comes after all those allowed so far
}

const paceBurst = 60

// turn waits until a request may be made, one of perMinute.
func (p *pace) turn(ctx context.Context, perMinute int) error {
	each := time.Minute / time.Duration(perMinute)
	p.mu.Lock()
	now := time.Now()
	if oldest := now.Add(-paceBurst * each); p.next.Before(oldest) {
		p.next = oldest
	}
	p.next = p.next.Add(each)
	wait := p.next.Sub(now)
	p.mu.Unlock()
	if wait <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// gaveIDs are the messages the sweeper's own calls of the intake gave, of askedBack at least, or of the
// last gaveAtOnce: none is the message the hook made of another file.
type gaveIDs struct {
	now, before map[string]bool
	since       time.Time
}

// gaveAtOnce bounds them: two such maps, some 10 MB.
const gaveAtOnce = 50_000

func (g *gaveIDs) add(id string, at time.Time) {
	if g.now == nil || len(g.now) >= gaveAtOnce || at.Sub(g.since) > askedBack {
		g.now, g.before, g.since = map[string]bool{}, g.now, at
	}
	g.now[id] = true
}

// gives is Intake.Receive, and remembers the message.
func (s *Sweeper) gives(ctx context.Context, u Upload) (string, error) {
	if err := s.pace.turn(ctx, cmp(s.PerMinute, 600)); err != nil {
		return "", err
	}
	id, err := s.Intake.Receive(ctx, u)
	if err == nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.gave.add(id, s.now())
	}
	return id, err
}

// given reports whether a message is one the sweeper's own calls gave.
func (s *Sweeper) given(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gave.now[id] || s.gave.before[id]
}

// backlog is how many files of a user wait, and since when the oldest does.
type backlog struct {
	files  int
	oldest time.Time
}

// SweepIntake is the Intake of the sweeper, which also looks for the files the hook recorded.
type SweepIntake interface {
	Intake
	// Recorded returns the id of the message the api received for the same file (its user, its
	// path and its content) at or after since, and that not does not name, "" when there is none. An
	// error says nothing of whether there is one.
	Recorded(ctx context.Context, u Upload, since time.Time, not func(id string) bool) (messageID string, err error)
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
	full     bool                 // the gateway took no more connections in this sweep
	halted   bool                 // no other call in this sweep: each would fail as the last ones did
	failing  int                  // sweeps of a user in a row that ended with a failure of everybody's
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

// neverRenamed is how long a file keeps a client's temporary name in an in folder, from when the sweeper
// first saw it, before it is set aside. Its client gave up between its upload and its rename, and each
// upload it makes again under that name is refused, since nobody may replace nor remove a file there
// (#928). maxTemporary is how many of a user are followed at once: the others are seen once these went.
const (
	neverRenamed = 30 * time.Minute
	maxTemporary = 1_000
)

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
	// More is true when files are left that the next sweep would send: it got through MaxFiles of a user.
	More bool
}

const (
	// filesPerTurn is how many files of a user a sweep sends before the next user's turn.
	filesPerTurn = 20
	// heldAtOnce is how many files the users of a sweep have to send at once, of any number that wait:
	// what bounds its memory, some 20 MB, whatever the number of users and of files.
	heldAtOnce = 50_000
	// maxFailing is how many users, with no file sent in between, end a sweep by a failure that is not
	// theirs.
	maxFailing = 3
	// maxReported bounds what a sweep says of the odd files of a user, one line each.
	maxReported = 50
)

// Folders is what the last sweep of every user found in the in folders, whatever it did with it.
type Folders struct {
	// Listed counts the users whose in folder SFTPGo told of: none, when it does not answer.
	Listed int
	// Left counts the files that have stayed there for more than a day (StaleTemporary), whatever
	// keeps them: a temporary name, a name that is refused, the partner's quota, a move that fails.
	// A person must look at them.
	Left int
}

// Folders says what the last sweep found. Continue, which looks at a part of the users, leaves it.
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
	s.mu.Lock()
	s.folders = Folders{}
	s.mu.Unlock()
	return s.sweep(ctx, s.Users, true)
}

// Continue is a sweep of the users the last one left files of (SweepReport.More), and of no other.
func (s *Sweeper) Continue(ctx context.Context) (SweepReport, error) {
	s.mu.Lock()
	users := s.more
	s.mu.Unlock()
	return s.sweep(ctx, users, false)
}

func (s *Sweeper) sweep(ctx context.Context, users []string, everybody bool) (SweepReport, error) {
	s.mu.Lock()
	s.calls.halted, s.calls.full, s.calls.failing, s.more = false, false, 0, nil
	s.mu.Unlock()
	s.recall(ctx)
	users = s.turns(users)
	share := cmp(s.MaxFiles, max(heldAtOnce/max(len(users), 1), filesPerTurn))
	// Without an account, one call at a time: two refused at once could ban the connectors (refusalPause).
	workers := 1
	if s.API.Account != "" {
		workers = min(cmp(s.Parallel, 4), len(users))
	}
	// Each user is in the line once at most, or with the worker that has its turn.
	line := make(chan *userSweep, len(users))
	var pending sync.WaitGroup
	for _, user := range users {
		pending.Add(1)
		line <- &userSweep{user: user, everybody: everybody, first: firstOf{max: share}}
	}
	go func() {
		pending.Wait()
		close(line)
	}()
	var ended sync.Mutex
	var report SweepReport
	var errs []error
	var working sync.WaitGroup
	// The first worker starts alone, until SFTPGo took one of its calls: a key, an account or an address
	// it refuses gets one refusal in a sweep, not one for each worker.
	taken := make(chan struct{})
	others := sync.OnceFunc(func() { close(taken) })
	for n := range workers {
		working.Go(func() {
			if n == 0 {
				defer others()
			} else {
				<-taken
			}
			for u := range line {
				over := s.turn(ctx, u)
				if u.answered {
					others()
				}
				if !over {
					line <- u
					continue
				}
				err := s.end(ctx, u)
				ended.Lock()
				report.add(u.report)
				if err != nil {
					errs = append(errs, err)
				}
				ended.Unlock()
				pending.Done()
			}
		})
	}
	working.Wait()
	if ctx.Err() != nil {
		errs = append(errs, ctx.Err())
	}
	report.Unswept = s.unswept()
	return report, errors.Join(errs...)
}

func (r *SweepReport) add(o SweepReport) {
	r.Recorded += o.Recorded
	r.Rejected += o.Rejected
	r.Failed += o.Failed
	r.More = r.More || o.More
}

// Backlog is how many files wait to be sent, left alone ones included, and for how long the oldest
// has, as the last listing of each user says.
func (s *Sweeper) Backlog() (files int, oldest time.Duration) {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.backlog {
		files += b.files
		if b.files > 0 {
			oldest = max(oldest, now.Sub(b.oldest))
		}
	}
	return files, oldest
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
// those it refused, the one refused the longest ago first. Among them, those whose last sweep failed
// go last: what fails for them must not keep a sweep from the others.
func (s *Sweeper) turns(users []string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	rank := func(user string) int64 {
		if s.API.Account != "" {
			return 0 // SFTPGo refuses none of them
		}
		if s.calls.accepted[user] {
			return -1
		}
		if at, ok := s.calls.refused[user]; ok {
			return at.UnixNano()
		}
		return 0
	}
	users = slices.Clone(users)
	last := func(user string) int {
		if s.failed[user] {
			return 1
		}
		return 0
	}
	slices.SortStableFunc(users, func(a, b string) int {
		return gocmp.Or(gocmp.Compare(rank(a), rank(b)), gocmp.Compare(last(a), last(b)))
	})
	return users
}

// mayCall reports whether the sweeper may call SFTPGo as user now.
func (s *Sweeper) mayCall(user string) bool {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.calls.halted || now.Before(s.calls.paused) {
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
	delete(s.backlog, user)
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
		c.halted, c.full = true, true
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
	// unnamed is true for a file whose client never renamed it: to set aside (neverRenamed).
	unnamed bool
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

// userSweep is the part of a sweep that is about one user. One worker at a time has it.
type userSweep struct {
	user string
	// everybody is true in a sweep of every user, which says what it finds (Folders).
	everybody bool
	begun     bool
	files     []left           // to send, in their order
	folders   map[string]bool  // those of the rules that exist
	tries     map[string]tries // of the files of the listing that failed: the others are forgotten
	first     firstOf          // the files of the listing to send first
	kept      backlog          // the files that wait for another sweep: failed, left alone
	// answered is true once SFTPGo took a call of this sweep of the user, and listed once the user has
	// its in folder read.
	answered, listed bool
	paused           bool // the intake asked to wait for this user
	report           SweepReport
	errs             []error
}

// turn sends the next files of a user, filesPerTurn at most, and reports whether its part of the sweep
// is over.
func (s *Sweeper) turn(ctx context.Context, u *userSweep) (over bool) {
	if !u.begun {
		u.begun = true
		if ctx.Err() != nil || !s.mayCall(u.user) {
			return true
		}
		if err := s.begin(ctx, u); err != nil {
			u.errs = append(u.errs, err)
			return true
		}
	}
	for range filesPerTurn {
		if len(u.files) == 0 || u.paused {
			return true
		}
		if ctx.Err() != nil || s.halted() {
			return true // the next sweep takes the others
		}
		f := u.files[0]
		u.files = u.files[1:]
		if !s.send(ctx, u, f) {
			return true
		}
	}
	return len(u.files) == 0
}

func (s *Sweeper) halted() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls.halted
}

// begin lists the files of a user, and chooses those to send: the files that failed least go first, so
// that files failing sweep after sweep do not take the MaxFiles places of the others; then the oldest,
// as the partner sent them. Hidden files are SFTPGo's own (uploads in progress), and a client's
// temporary name is a file it has not renamed yet, still incomplete (Temporary).
func (s *Sweeper) begin(ctx context.Context, u *userSweep) error {
	now := s.now()
	after, maxTries := cmp(s.After, 10*time.Minute), cmp(s.MaxTries, 3)
	s.mu.Lock()
	previous, wait, seen, before := s.tries[u.user], s.waits[u.user], s.ahead[u.user], s.backlog[u.user]
	odd := &oddities{reported: s.stale[u.user], say: func(file string) saying { return s.sayOf(u.user, file) }}
	s.mu.Unlock()
	u.folders, u.tries = map[string]bool{}, map[string]tries{}
	// The age of a file is the time since it was written, or since it was first seen when that
	// time is still to come.
	ahead := map[string]time.Time{}
	age := func(f left) time.Duration {
		if !f.LastModified.After(now) {
			return now.Sub(f.LastModified)
		}
		since, ok := seen[f.id]
		if !ok {
			since = now
		}
		ahead[f.id] = since
		return now.Sub(since)
	}
	stay, temporary := 0, 0
	var unnamed []left
	for _, dir := range []string{InDir, WaitingDir} {
		if dir == WaitingDir && !u.folders[WaitingDir] {
			break
		}
		err := s.API.Walk(ctx, u.user, dir, func(e Entry) bool {
			if e.Dir() {
				switch folder := path.Join(dir, e.Name); folder {
				case ProcessedDir, WaitingDir, RejectedDir:
					u.folders[folder] = true
				default:
					odd.folder(folder)
				}
				return true
			}
			f := leftIn(dir, e)
			// A hidden file is SFTPGo's own: an upload in progress.
			if e.Regular() && !strings.HasPrefix(e.Name, ".") && now.Sub(f.at) >= StaleTemporary {
				stay++
			}
			switch {
			case !e.Regular():
				return true // a link, a device
			case CheckName(e.Name) != nil:
				odd.name(f)
				return true
			case Temporary(f.upload):
				if since := now.Sub(f.LastModified); since >= StaleTemporary {
					odd.temporary(f, since)
				}
				if dir != InDir || strings.HasPrefix(e.Name, uploading) || temporary >= maxTemporary {
					return true
				}
				temporary++
				since, ok := seen[f.id]
				if !ok {
					since = now
				}
				ahead[f.id] = since
				if now.Sub(since) < neverRenamed {
					return true
				}
				f.unnamed = true
			case dir == InDir && age(f) < after:
				return true // its hook call may not be over
			}
			if t, ok := previous[f.id]; ok {
				f.tries = t
				u.tries[f.id] = t // kept as it is unless this sweep gets to the file
			}
			switch {
			case f.notMoved >= maxTries: // left alone: logged when it was given up
				u.kept.add(f.at)
			case f.unnamed:
				unnamed = append(unnamed, f)
			default:
				u.first.add(f)
			}
			return true
		})
		u.answered = u.answered || err == nil
		var status *StatusError
		if dir == InDir && errors.As(err, &status) && status.Status == http.StatusNotFound {
			u.answered = true
			if s.API.Account != "" {
				s.found(u, 0)
				s.noFolder(u.user)
				return nil
			}
			break // no in folder yet: nothing was uploaded
		}
		if err != nil {
			return err
		}
	}
	s.found(u, stay)
	u.listed = true
	s.acceptedAs(ctx, u.user)
	odd.end()
	s.mu.Lock()
	keep(&s.stale, u.user, odd.seen)
	keep(&s.ahead, u.user, ahead)
	s.mu.Unlock()
	u.files = u.first.sorted()
	if all := u.left(); all.files > 0 && before.files == 0 {
		s.Log.Warn("uploads wait in the in folder, their hook call having failed: sending them again",
			"user", u.user, "files", all.files, "oldestSeconds", int(now.Sub(all.oldest).Seconds()))
	}
	u.files = append(unnamed, u.files...) // they stop the uploads to come, and are few
	u.paused = now.Before(wait)           // the intake asked to wait: nothing is downloaded again before
	return nil
}

// found counts a folder that SFTPGo told of, and the files that stay in it.
func (s *Sweeper) found(u *userSweep, stay int) {
	if !u.everybody {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.folders.Listed++
	s.folders.Left += stay
}

// left is what of the listing still waits: what the sweep did not come to, and what it could not send.
func (u *userSweep) left() backlog {
	all := u.kept
	all.join(u.first.others)
	for _, f := range u.files {
		if !f.unnamed {
			all.add(f.at)
		}
	}
	return all
}

// end keeps what the sweep of a user learnt, and gives its error.
func (s *Sweeper) end(ctx context.Context, u *userSweep) error {
	u.report.More = u.report.Recorded+u.report.Rejected > 0 && u.first.others.files > 0 && len(u.files) == 0
	err := errors.Join(u.errs...)
	s.mu.Lock()
	if u.listed {
		keep(&s.tries, u.user, u.tries)
		keep(&s.backlog, u.user, u.left())
	}
	if u.report.More {
		s.more = append(s.more, u.user)
	}
	keep(&s.failed, u.user, err != nil)
	s.mu.Unlock()
	if err == nil {
		return nil
	}
	if s.refusedAs(u.user, err) {
		s.note(ctx, u.user, false)
		return nil
	}
	s.failedFor(ctx, err)
	return fmt.Errorf("user %q: %w", u.user, err)
}

// failedFor ends the sweep when err, which ended that of a user, is what the other users would get:
// the token of the intake refused, or maxFailing users, with no file sent in between, whose sweep ended
// by a failure that is not theirs. Their files are then not downloaded for nothing, each until its
// timeout.
func (s *Sweeper) failedFor(ctx context.Context, err error) {
	if ctx.Err() != nil {
		return
	}
	var answer *intake.StatusError
	isAnswer := errors.As(err, &answer)
	s.mu.Lock()
	defer s.mu.Unlock()
	c := &s.calls
	switch {
	case isAnswer && answer.StatusCode == http.StatusUnauthorized:
		c.halted = true
	case everybodys(err):
		if c.failing++; c.failing == maxFailing && !c.halted {
			c.halted = true
			obs.LogWarn(ctx, s.Log, "the sweep of the SFTP gateway stops: the intake, the archive or the gateway fails for every user", err)
		}
	}
}

// everybodys reports whether an error is a failure of the intake, the archive or SFTPGo itself: no
// answer, or one that says nothing of the file, the user or the configuration. An answer of SFTPGo that
// is cut short or too slow is about the file or the folder it gives: one user with a folder that takes
// too long must not end the sweep of the others.
func everybodys(err error) bool {
	var silent Silent
	if errors.As(err, &silent) {
		return true
	}
	if _, later := retry.AfterOf(err); !later || errors.Is(err, ErrUnnamedUser) {
		return false
	}
	var answer *intake.StatusError
	return !errors.As(err, &answer) ||
		!answer.RefusesTheCaller() && !answer.RefusesTheFile() && answer.StatusCode != http.StatusTooManyRequests
}

// send sends one file, and reports whether the next ones of the user can be.
func (s *Sweeper) send(ctx context.Context, u *userSweep, f left) bool {
	t := f.tries
	rejected, err := s.resend(ctx, u.user, f, s.now(), u.folders)
	if later, ok := retry.AfterOf(err); ok {
		// The intake unavailable, or the partner's quota (#480, 429): not the file's failure,
		// and the user's next files would get the same. They wait for the next sweep, or for
		// the time the intake gave.
		u.report.Failed++
		t.failed++ // logged as a warning from now on
		u.tries[f.id] = t
		u.kept.add(f.at)
		if later == 0 {
			u.errs = append(u.errs, err)
			return false
		}
		// This user's wait, kept and logged here: in the sweep's error, it would be taken for
		// the wait of every user.
		s.mu.Lock()
		keep(&s.waits, u.user, s.now().Add(later))
		s.mu.Unlock()
		s.Log.Warn("the intake asked to wait: the user's uploads are sent again later", "user", u.user,
			"waitSeconds", int(later.Seconds()))
		return false
	}
	if refusalOf(err) != notRefused {
		// SFTPGo's refusal, not the file's failure: the next files would get it too, and each
		// call would count against the address of the connectors.
		u.report.Failed++
		u.errs = append(u.errs, err)
		u.kept.add(f.at)
		return false
	}
	switch {
	case errors.Is(err, errGone), errors.Is(err, errChanged):
		s.sayOf(u.user, f.path())(slog.LevelWarn, "an upload left in the in folder was not taken", "reason", err.Error())
		t.failed++ // the files that can be taken go first at the next sweep
		u.tries[f.id] = t
		if errors.Is(err, errChanged) {
			u.kept.add(f.at)
		}
	case err != nil:
		u.report.Failed++
		t.failed++
		if errors.Is(err, errNotMoved) {
			t.notMoved++
		}
		u.tries[f.id] = t
		u.kept.add(f.at)
		u.errs = append(u.errs, err)
		if t.notMoved == cmp(s.MaxTries, 3) {
			s.sayOf(u.user, f.path())(slog.LevelError, "an upload left in the in folder cannot be moved out of it: left alone until a restart, a person must look",
				"tries", t.failed)
		}
	default:
		if rejected {
			u.report.Rejected++
		} else {
			u.report.Recorded++
		}
		delete(u.tries, f.id)
		s.mu.Lock()
		s.calls.failing = 0
		s.mu.Unlock()
	}
	return true
}

func (b *backlog) add(at time.Time) {
	if b.files == 0 || at.Before(b.oldest) {
		b.oldest = at
	}
	b.files++
}

func (b *backlog) join(o backlog) {
	if o.files > 0 {
		b.add(o.oldest)
		b.files += o.files - 1
	}
}

// keep sets a value of a map that may not be made yet. s.mu is held.
func keep[V any](m *map[string]V, key string, value V) {
	if *m == nil {
		*m = map[string]V{}
	}
	(*m)[key] = value
}

// firstOf keeps the max files to send first, of any number: a heap, the last of them at its root.
type firstOf struct {
	max    int
	files  []left
	others backlog // those that are not among them
}

// inOrder compares two files by the order they are sent in.
func inOrder(a, b left) int {
	return gocmp.Or(gocmp.Compare(a.failed, b.failed), a.at.Compare(b.at), strings.Compare(a.upload, b.upload), strings.Compare(a.id, b.id))
}

func (h *firstOf) Len() int           { return len(h.files) }
func (h *firstOf) Less(i, j int) bool { return inOrder(h.files[i], h.files[j]) > 0 }
func (h *firstOf) Swap(i, j int)      { h.files[i], h.files[j] = h.files[j], h.files[i] }
func (h *firstOf) Push(f any)         { h.files = append(h.files, f.(left)) }
func (h *firstOf) Pop() any {
	f := h.files[len(h.files)-1]
	h.files = h.files[:len(h.files)-1]
	return f
}

func (h *firstOf) add(f left) {
	if len(h.files) < h.max {
		heap.Push(h, f)
		return
	}
	if inOrder(f, h.files[0]) < 0 {
		f, h.files[0] = h.files[0], f
		heap.Fix(h, 0)
	}
	h.others.add(f.at)
}

func (h *firstOf) sorted() []left {
	slices.SortFunc(h.files, inOrder)
	return h.files
}

// oddities are what a person must look at in the in folder of a user, said once each: a file whose
// name the sweeper cannot send, one under a temporary name for more than StaleTemporary, and a folder
// that is not of the rules, since no rule and no sweep looks into it. Over maxReported of them, their
// number.
type oddities struct {
	reported map[string]bool // at the last sweep
	seen     map[string]bool // what is no longer there is forgotten
	others   int
	say      func(file string) saying
}

// fresh reports whether what id is must be said now.
func (o *oddities) fresh(id string) bool {
	if len(o.seen) >= maxReported && !o.reported[id] {
		o.others++
		return false
	}
	if o.seen == nil {
		o.seen = map[string]bool{}
	}
	o.seen[id] = true
	return !o.reported[id]
}

func (o *oddities) name(f left) {
	if o.fresh(f.id) {
		o.say(strconv.QuoteToASCII(f.path()))(slog.LevelError, "a file of the in folder whose name the sweeper cannot send: a line break, a backslash, or one SFTPGo's listing does not give as it is; a person must rename it on the gateway",
			"errorCode", "SFTPGO_FILE_NAME")
	}
}

func (o *oddities) temporary(f left, age time.Duration) {
	if o.fresh(f.id) {
		o.say(f.path())(slog.LevelWarn, "a file has kept a temporary name in the in folder for more than a day, so it is not recorded: the client did not rename it, or its name is one Libredi takes for a temporary one; a person must look",
			"ageHours", int(age.Hours()))
	}
}

func (o *oddities) folder(folder string) {
	if o.fresh(folder) {
		o.say(folder)(slog.LevelWarn, "a folder in the in folder: files are taken from the in folder itself only, so those the client puts in this one are not recorded; a person must look")
	}
}

// end says how many more there are, when that begins.
func (o *oddities) end() {
	const more = "\x00more"
	if o.others == 0 {
		return
	}
	if !o.reported[more] {
		o.say("")(slog.LevelWarn, "other files and folders of the in folder are not recorded for such reasons", "others", o.others)
	}
	o.seen[more] = true
}

func cmp[T int | int64 | time.Duration](v, otherwise T) T {
	if v <= 0 {
		return otherwise
	}
	return v
}

// resend handles one file the hook did not record. rejected is true when it was set aside. The
// first time a file is found in /in is an error in the logs: its hook call failed, and its rule did
// not move it to WaitingDir. The next times, it is a warning.
func (s *Sweeper) resend(ctx context.Context, user string, f left, now time.Time, folders map[string]bool) (rejected bool, err error) {
	say := s.sayOf(user, f.path(), "ageSeconds", int(now.Sub(f.at).Seconds()))
	if f.unnamed {
		return true, s.setAside(ctx, user, f, now, folders, say, "its client never renamed it from a temporary name, which refuses its next uploads under that name; ask whether the whole file came since")
	}
	switch {
	case f.failed > 0:
		say(slog.LevelWarn, "an upload left in the in folder is still not recorded: trying again", "tries", f.failed)
	case f.dir == InDir:
		say(slog.LevelError, "an upload was left in the in folder, its hook call having failed: sending it again")
	}
	limit := cmp(s.MaxSize, 50<<20)
	if f.Size > limit {
		return true, s.setAside(ctx, user, f, now, folders, say, "larger than the intake accepts")
	}
	// Streamed from SFTPGo to the archive, never more than the size listed: the sweeper holds a
	// few kilobytes of a file, and a file that grew is left for a later sweep.
	body, written, err := s.API.Open(ctx, user, f.path())
	var status *StatusError
	switch {
	case errors.As(err, &status) && status.Status == 404:
		return false, errGone // moved meanwhile, or a name SFTPGo's listing could not render
	case err != nil:
		return false, err
	case f.dir == InDir && !written.IsZero() && written.Unix() != f.LastModified.Unix():
		_ = body.Close()
		return false, errChanged // another upload of the name since the listing, whose hook call may run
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
		id, err = s.gives(ctx, u) // the hook's own key: the api knows the upload if the hook recorded it
		return id, false, err
	}
	// A message of this file, received since it was written: the hook did record it. Not one that a sweep
	// gave to another upload of the same content; this file's own, when a sweep could not move it, comes
	// back with the key it had. A client that keeps the times of its files gives one written months
	// ago: the question goes back askedBack at most, as the api reads every message since. Without
	// the answer, the file is recorded: a duplicate at worst, where waiting for it could be for ever.
	since := f.LastModified
	if oldest := s.now().Add(-askedBack); since.Before(oldest) {
		since = oldest
	}
	if err := s.pace.turn(ctx, cmp(s.PerMinute, 600)); err != nil {
		return "", false, err
	}
	askCtx, cancel := context.WithTimeout(ctx, askTimeout)
	id, err = s.Intake.Recorded(askCtx, u, since, s.given)
	cancel()
	switch {
	case errors.Is(err, ErrUnnamedUser):
		return "", false, err
	case err != nil:
		say(slog.LevelWarn, "the api does not say whether it has the file already: recording it", obs.ErrorFields(err)...)
	case id != "":
		return id, true, nil
	}
	id, err = s.gives(ctx, u)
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
		if file != "" {
			s.Log.Debug(msg, append(args, "file", file)...)
		}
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
		case errors.As(err, &status) && status.Status == http.StatusNotFound:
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
func (s *Sweeper) has(ctx context.Context, user, file string) (found bool, err error) {
	err = s.API.Walk(ctx, user, path.Dir(file), func(e Entry) bool {
		found = e.Name == path.Base(file)
		return !found
	})
	return found, err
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
