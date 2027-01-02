package sftpgateway

import (
	"context"
	"errors"
	"io/fs"
	"strings"
	"time"
)

// Untaken is what waits in the out folder of a user: the files Libredi delivered there, which it has not
// taken and deleted.
type Untaken struct {
	User   string
	Files  int
	Oldest time.Time // when the oldest of them was put there; zero without one
}

// Untaken looks at the out folders of users, one after the other, and gives what waits in each it could
// read, nothing when there is no such folder: the error joins those of the others. A delivery is done once its file is in the folder, so only
// this tells a partner that stopped coming. A name that begins with a dot is a file being written.
func (a *API) Untaken(ctx context.Context, users []string) ([]Untaken, error) {
	if a.Account == "" {
		return nil, ErrNoAccount
	}
	var found []Untaken
	var errs []error
	for _, user := range users {
		if _, err := a.outboxes.state(); err != nil {
			return found, errors.Join(append(errs, err)...) // refused: the next call would be too
		}
		u := Untaken{User: user}
		err := a.Walk(ctx, user, OutDir, func(e Entry) bool {
			if e.Regular() && !strings.HasPrefix(e.Name, ".") {
				u.Files++
				if u.Oldest.IsZero() || e.LastModified.Before(u.Oldest) {
					u.Oldest = e.LastModified
				}
			}
			return true
		})
		switch {
		case errors.Is(err, fs.ErrPermission):
			return found, errors.Join(append(errs, outFolderError{err})...) // the account's, whoever the user is
		case err != nil && !errors.Is(err, fs.ErrNotExist): // not no such user, or no folder: a delivery says it
			errs = append(errs, err)
		default:
			found = append(found, u)
		}
	}
	return found, errors.Join(errs...)
}
