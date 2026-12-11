package sftpgateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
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
type Sweeper struct {
	API     *API
	Users   []string
	After   time.Duration // a file this old was not handled by the hook; 10 min when zero
	Intake  Intake
	Archive archive.Archive
	MaxSize int64        // as the hook's; 50 MiB when zero
	Log     *slog.Logger // where each file left in /in is reported
	Now     func() time.Time
}

// SweepReport counts what a sweep did, for the metrics.
type SweepReport struct {
	Recorded int // files sent again and recorded, moved to /in/.processed
	Rejected int // files refused for good, moved to /in/.rejected
	Failed   int // files left in /in for the next sweep
}

// Sweep looks at the in folder of every user once. The error joins what failed; the files
// that did not fail are handled whatever happened to the others.
func (s *Sweeper) Sweep(ctx context.Context) (SweepReport, error) {
	var report SweepReport
	var errs []error
	for _, user := range s.Users {
		if err := s.sweepUser(ctx, user, &report); err != nil {
			errs = append(errs, fmt.Errorf("user %q: %w", user, err))
		}
	}
	return report, errors.Join(errs...)
}

func (s *Sweeper) sweepUser(ctx context.Context, user string, report *SweepReport) error {
	entries, err := s.API.List(ctx, user, InDir)
	var status *StatusError
	if errors.As(err, &status) && status.Status == 404 {
		return nil // no in folder yet: nothing was uploaded
	}
	if err != nil {
		return err
	}
	after := s.After
	if after <= 0 {
		after = 10 * time.Minute
	}
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	var errs []error
	for _, e := range entries {
		// Hidden files are SFTPGo's own (.processed, uploads in progress) and the sweeper's.
		if !e.Regular() || strings.HasPrefix(e.Name, ".") || CheckName(e.Name) != nil ||
			now().Sub(e.LastModified) < after {
			continue
		}
		switch rejected, err := s.resend(ctx, user, e, now()); {
		case err != nil:
			report.Failed++
			errs = append(errs, err)
		case rejected:
			report.Rejected++
		default:
			report.Recorded++
		}
	}
	return errors.Join(errs...)
}

// resend handles one file left in /in. rejected is true when it was set aside.
func (s *Sweeper) resend(ctx context.Context, user string, e Entry, now time.Time) (rejected bool, err error) {
	file := path.Join(InDir, e.Name)
	log := s.Log.With("user", user, "file", file, "ageSeconds", int(now.Sub(e.LastModified).Seconds()))
	log.Error("an upload was left in the in folder, its hook call having failed: sending it again")
	limit := s.MaxSize
	if limit <= 0 {
		limit = 50 << 20
	}
	body, err := s.API.Download(ctx, user, file, limit)
	if errors.Is(err, ErrTooLarge) {
		return true, s.setAside(ctx, user, e, now, log, "larger than the intake accepts")
	}
	if err != nil {
		return false, err
	}
	ref, size, err := s.Archive.Put(ctx, bytes.NewReader(body))
	if errors.Is(err, archive.ErrTooLarge) {
		return true, s.setAside(ctx, user, e, now, log, "larger than the archive accepts")
	}
	if err != nil {
		return false, err
	}
	u := Upload{User: user, Path: file, FileName: e.Name, Ref: ref, Size: size,
		IdempotencyKey: uploadKey(user, file, body)}
	id, err := s.Intake.Receive(ctx, u)
	if errors.Is(err, ErrRejected) {
		return true, s.setAside(ctx, user, e, now, log, "refused by the intake")
	}
	if err != nil {
		return false, err
	}
	// Recorded: a failed move leaves the file for the next sweep, which gets the same message.
	if err := s.moveTo(ctx, user, e, ProcessedDir, now); err != nil {
		return false, fmt.Errorf("recorded as message %s, then: %w", id, err)
	}
	log.Info("an upload left in the in folder is recorded", "messageId", id)
	return false, nil
}

func (s *Sweeper) setAside(ctx context.Context, user string, e Entry, now time.Time, log *slog.Logger, why string) error {
	if err := s.moveTo(ctx, user, e, RejectedDir, now); err != nil {
		return err
	}
	log.Error("an upload left in the in folder is set aside in "+RejectedDir, "reason", why)
	return nil
}

// moveTo moves a file of /in to dir under a unique name, as the rule does:
// "<unix nanoseconds>-<name>".
func (s *Sweeper) moveTo(ctx context.Context, user string, e Entry, dir string, now time.Time) error {
	if err := s.API.Mkdir(ctx, user, dir); err != nil {
		return err
	}
	return s.API.Move(ctx, user, path.Join(InDir, e.Name), path.Join(dir, strconv.FormatInt(now.UnixNano(), 10)+"-"+e.Name))
}

// CheckName accepts a plain file name of SFTPGo's listing: no path, no control character.
func CheckName(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
		return fmt.Errorf("invalid file name %q", name)
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("invalid file name %q", name)
		}
	}
	return nil
}
