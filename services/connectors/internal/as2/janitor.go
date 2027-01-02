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
	// LeftoverAge is for what nobody will read: the word of the relay on a delivery that is over, a
	// content without its description, what a replica of the gateway left that is gone.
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
		{folders.inbox(), LeftoverAge, orphan},
	}
	var errs []error
	for _, rule := range rules {
		n, err := clean(ctx, rule.folder, now, rule.age, rule.only)
		removed += n
		errs = append(errs, err)
	}
	// The gateway looks after its own state. A replica that only receives has a folder of its own, which
	// nobody looks after once the replica is gone.
	left, err := filepath.Glob(folders.state() + "-*")
	errs = append(errs, err)
	for _, folder := range left {
		n, err := clean(ctx, folder, now, LeftoverAge, nil)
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

// Backlog is what waits in the folders: for how long the gateway has taken no file of an endpoint that has
// some, the longest of them, and the age of the oldest file it received that is not recorded. Zero when
// nothing waits. Files that wait their turn behind those of a slow partner are no trouble of the gateway.
func Backlog(folders Folders, now time.Time) (toSend, received time.Duration) {
	oldest := func(folder, suffix string) (at time.Time) {
		entries, _ := os.ReadDir(folder)
		for _, entry := range entries {
			if !entry.Type().IsRegular() || strings.HasPrefix(entry.Name(), ".") || !strings.HasSuffix(entry.Name(), suffix) {
				continue
			}
			if info, err := entry.Info(); err == nil && (at.IsZero() || info.ModTime().Before(at)) {
				at = info.ModTime()
			}
		}
		return at
	}
	each := func(root string, age func(folder, id string) time.Time) (longest time.Duration) {
		endpoints, _ := os.ReadDir(root)
		for _, e := range endpoints {
			if at := age(filepath.Join(root, e.Name()), e.Name()); e.IsDir() && !at.IsZero() {
				longest = max(longest, now.Sub(at))
			}
		}
		return longest
	}
	toSend = each(filepath.Join(folders.Exchange, "outbox"), func(folder, id string) time.Time {
		at := oldest(folder, "")
		if last := lastProgress(folders, id); !at.IsZero() && last.After(at) {
			return last
		}
		return at
	})
	return toSend, each(folders.inbox(), func(folder, _ string) time.Time { return oldest(folder, ".json") })
}
