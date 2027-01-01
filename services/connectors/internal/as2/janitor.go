package as2

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// How long what is left behind stays.
const (
	// OutcomeAge is for the outcome of a delivery that is over: as long as its job may come back.
	OutcomeAge = 30 * 24 * time.Hour
	// LeftoverAge is for what nobody will read: the messages the gateway refused or gave up on, whose
	// content is in the archive or was never ours; a content without its description.
	LeftoverAge = 7 * 24 * time.Hour
	// hiddenAge is for a file whose writer stopped before it gave it its name.
	hiddenAge = 24 * time.Hour
)

// Clean removes what is left behind in the folders of the exchange. Files set aside stay: a person
// decides. It returns how many files went.
func Clean(ctx context.Context, folders Folders, now time.Time) (removed int, err error) {
	rules := []struct {
		folder string
		age    time.Duration
		only   func(folder, name string) bool
	}{
		{folders.outcomes(), OutcomeAge, nil},
		{folders.relayed(), LeftoverAge, nil},
		{filepath.Join(folders.state(), "failed"), LeftoverAge, nil},
		{filepath.Join(folders.state(), "refused"), LeftoverAge, nil},
		{filepath.Join(folders.state(), "resend-failed"), LeftoverAge, nil},
		// A message waits for its receipt an hour; a week later nothing will come for it.
		{filepath.Join(folders.state(), "pending"), LeftoverAge, nil},
		{filepath.Join(folders.state(), "pending-info"), LeftoverAge, nil},
		{folders.inbox(), LeftoverAge, orphan},
	}
	var errs []error
	for _, rule := range rules {
		n, err := clean(ctx, rule.folder, now, rule.age, rule.only)
		removed += n
		errs = append(errs, err)
	}
	n, err := clean(ctx, filepath.Join(folders.Exchange, "outbox"), now, hiddenAge, func(string, string) bool { return false })
	return removed + n, errors.Join(append(errs, err)...)
}

// orphan reports a content of the inbox whose description is gone: recorded, then not removed.
func orphan(folder, name string) bool {
	content, isContent := strings.CutSuffix(name, ".data")
	if !isContent {
		return false
	}
	_, err := os.Lstat(filepath.Join(folder, content+".json"))
	return errors.Is(err, fs.ErrNotExist)
}

// clean removes the files of a folder and its subfolders last written before the age, the hidden ones
// after hiddenAge.
func clean(ctx context.Context, root string, now time.Time, age time.Duration, only func(folder, name string) bool) (removed int, err error) {
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		limit := age
		if strings.HasPrefix(entry.Name(), ".") {
			limit = hiddenAge
		} else if only != nil && !only(filepath.Dir(path), entry.Name()) {
			return nil
		}
		if !older(path, now.Add(-limit)) {
			return nil
		}
		if err := remove(path); err != nil {
			return err
		}
		removed++
		return nil
	})
	return removed, err
}

// Backlog is what waits in the folders: the age of the oldest file the gateway has not taken, and of
// the oldest one it received that is not recorded. Zero when nothing waits.
func Backlog(folders Folders, now time.Time) (toSend, received time.Duration) {
	oldest := func(root, suffix string) (age time.Duration) {
		_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || !entry.Type().IsRegular() || strings.HasPrefix(entry.Name(), ".") || !strings.HasSuffix(entry.Name(), suffix) {
				return nil
			}
			if info, err := entry.Info(); err == nil {
				age = max(age, now.Sub(info.ModTime()))
			}
			return nil
		})
		return age
	}
	return oldest(filepath.Join(folders.Exchange, "outbox"), ""), oldest(folders.inbox(), ".json")
}
