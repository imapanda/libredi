package as2

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Message is a received file, as the gateway describes it (InboxModule). Its receipt is sent: the
// partner will not send it again.
type Message struct {
	MessageID   string    `json:"messageId"`
	FileName    string    `json:"fileName"`
	ContentType string    `json:"contentType"`
	Size        int64     `json:"size"`
	SHA256      string    `json:"sha256"`
	Encrypted   bool      `json:"encrypted"`
	SignedWith  string    `json:"signedWith"`
	EncryptedTo string    `json:"encryptedTo"`
	ReceivedAt  time.Time `json:"receivedAt"`
}

// MessageKey names a received message by its Message-ID, which the partner wrote: 32 hexadecimal
// digits, whatever it holds.
func MessageKey(messageID string) string {
	sum := sha256.Sum256([]byte(messageID))
	return hex.EncodeToString(sum[:16])
}

// Inbox gives the files the gateway received to the intake.
type Inbox struct {
	Folders Folders
	Archive archive.Archive
	// Record records an archived file. An error that retry.IsPermanent reports sets the file aside;
	// one with a wait (retry.AfterOf) stops its endpoint for that long; the others are tried again.
	Record func(ctx context.Context, e Endpoint, m Message, ref archive.Ref, size int64) error
	// SetAside is told of a file that is not recorded for good, and where it went.
	SetAside func(e Endpoint, m Message, code string)
	// Failed is told of what stops an endpoint until the next scan.
	Failed func(e Endpoint, err error)
	// Parallel is how many endpoints are read at once; 4 when zero.
	Parallel int
	Now      func() time.Time

	mu    sync.Mutex
	until map[string]time.Time // endpoint id -> not before; everyone: what is behind the inbox failed
	fails int                  // how many times in a row it did
}

// everyone is the place in until of a pause of the whole inbox.
const everyone = ""

// The pause after the api, the database or the archive failed, doubled each time. Each file tried is read
// and archived first, and there may be hundreds of endpoints with some.
const (
	pauseFirst = 15 * time.Second
	pauseMost  = 5 * time.Minute
	// saidEvery is how often the files of an endpoint the api does not have are spoken of.
	saidEvery = time.Hour
)

// Codes of a file set aside.
const (
	CodeRefused = "REFUSED"
	CodeDamaged = "DAMAGED"
)

var endpointFolder = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

func (i *Inbox) now() time.Time {
	if i.Now != nil {
		return i.Now()
	}
	return time.Now()
}

// Scan takes what the gateway received, oldest first for each endpoint. Run it under a lease. Every
// file is archived, then recorded, then removed: a scan cut short anywhere takes it again, and the
// intake knows it by the Message-ID and the content. endpoint finds an endpoint by its id, disabled ones
// included: their files were acknowledged before.
func (i *Inbox) Scan(ctx context.Context, endpoint func(id string) (Endpoint, bool)) (taken int, err error) {
	if i.now().Before(i.notBefore(everyone)) {
		return 0, nil
	}
	folders, err := os.ReadDir(i.Folders.inbox())
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var (
		wg    sync.WaitGroup
		mu    sync.Mutex
		slots = make(chan struct{}, max(cmp.Or(i.Parallel, 4), 1))
	)
	for _, f := range folders {
		if !f.IsDir() || !endpointFolder.MatchString(f.Name()) || ctx.Err() != nil {
			continue
		}
		if i.now().Before(i.notBefore(f.Name())) || i.now().Before(i.notBefore(everyone)) {
			continue
		}
		e, known := endpoint(f.Name())
		if !known {
			e = Endpoint{ID: f.Name(), Name: "endpoint " + f.Name()}
			if names, err := descriptions(filepath.Join(i.Folders.inbox(), f.Name()), 1); err == nil && len(names) > 0 {
				i.failed(e, errors.New("as2: files received for an endpoint the api does not have: they stay where they are"))
				i.stopUntil(e.ID, i.now().Add(saidEvery))
			}
			continue
		}
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			n, err := i.endpoint(ctx, e)
			if err != nil && ctx.Err() == nil {
				switch wait, later := retry.AfterOf(err); {
				case wait > 0: // a partner's quota, or the api says when
					i.stopUntil(e.ID, i.now().Add(wait))
				case later: // the next endpoint would get the same
					i.pause()
				default: // this folder
					i.stopUntil(e.ID, i.now().Add(pauseFirst))
				}
				i.failed(e, err)
			} else if n > 0 {
				i.resume()
			}
			mu.Lock()
			taken += n
			mu.Unlock()
		})
	}
	wg.Wait()
	return taken, ctx.Err()
}

// Any reports whether something may be taken: an idle gateway costs the database nothing. It reads names
// only, as it is asked every few seconds.
func (i *Inbox) Any() bool {
	if i.now().Before(i.notBefore(everyone)) {
		return false
	}
	folders, err := os.ReadDir(i.Folders.inbox())
	if err != nil {
		return false
	}
	for _, f := range folders {
		if !f.IsDir() || !endpointFolder.MatchString(f.Name()) || i.now().Before(i.notBefore(f.Name())) {
			continue
		}
		entries, err := os.ReadDir(filepath.Join(i.Folders.inbox(), f.Name()))
		if err == nil && slices.ContainsFunc(entries, func(e fs.DirEntry) bool {
			return strings.HasSuffix(e.Name(), ".json") && !strings.HasPrefix(e.Name(), ".")
		}) {
			return true
		}
	}
	return false
}

func (i *Inbox) failed(e Endpoint, err error) {
	if i.Failed != nil {
		i.Failed(e, err)
	}
}

// pause stops the whole inbox, for longer each time in a row. Of the endpoints tried together, one counts.
func (i *Inbox) pause() {
	i.mu.Lock()
	defer i.mu.Unlock()
	now := i.now()
	if now.Before(i.until[everyone]) {
		return
	}
	if i.until == nil {
		i.until = map[string]time.Time{}
	}
	i.until[everyone] = now.Add(min(pauseFirst<<min(i.fails, 10), pauseMost))
	i.fails++
}

func (i *Inbox) resume() {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.fails = 0
}

func (i *Inbox) notBefore(id string) time.Time {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.until[id]
}

func (i *Inbox) stopUntil(id string, t time.Time) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.until == nil {
		i.until = map[string]time.Time{}
	}
	i.until[id] = t
}

// batch bounds what one scan takes of an endpoint, so that a partner that sends thousands of files
// does not keep the others waiting.
const batch = 200

func (i *Inbox) endpoint(ctx context.Context, e Endpoint) (taken int, err error) {
	defer obs.Recovered(&err) // a file that leads to a bug stops its endpoint alone (docs/failure-modes.md)
	folder := filepath.Join(i.Folders.inbox(), e.ID)
	names, err := descriptions(folder, batch)
	if err != nil {
		return 0, err
	}
	for _, name := range names {
		if err := ctx.Err(); err != nil {
			return taken, err
		}
		if err := i.take(ctx, e, folder, name); err != nil {
			return taken, err // the next file would most likely fail the same
		}
		taken++
	}
	return taken, nil
}

// descriptions lists the descriptions of a folder, oldest first, n at most. What is still being
// written starts with a dot.
func descriptions(folder string, n int) ([]string, error) {
	entries, err := os.ReadDir(folder)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	type file struct {
		name string
		at   time.Time
	}
	var files []file
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() {
			files = append(files, file{entry.Name(), info.ModTime()})
		}
	}
	slices.SortFunc(files, func(a, b file) int { return cmp.Or(a.at.Compare(b.at), strings.Compare(a.name, b.name)) })
	files = files[:min(n, len(files))]
	names := make([]string, len(files))
	for k, f := range files {
		names[k] = f.name
	}
	return names, nil
}

func (i *Inbox) take(ctx context.Context, e Endpoint, folder, name string) error {
	description := filepath.Join(folder, name)
	data := strings.TrimSuffix(description, ".json") + ".data"
	var m Message
	text, err := readSmall(description)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // another replica, which had the lease before, was not done with it
	}
	if err == nil && json.Unmarshal(text, &m) != nil {
		err = errDamaged
	}
	if errors.Is(err, errDamaged) {
		return i.aside(e, m, description, data, CodeDamaged)
	}
	if err != nil {
		return err // the disk, or too many files open: nothing is wrong with the file
	}
	// A file, and not the name of another one: the gateway writes none.
	info, err := os.Lstat(data)
	if errors.Is(err, fs.ErrNotExist) {
		if _, err := os.Lstat(description); errors.Is(err, fs.ErrNotExist) {
			return nil // taken meanwhile
		}
		return i.aside(e, m, description, data, CodeDamaged)
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return i.aside(e, m, description, data, CodeDamaged)
	}
	f, err := openFile(data)
	if err != nil {
		return err // at the next scan it is looked at again
	}
	ref, size, err := i.Archive.Put(ctx, f)
	_ = f.Close()
	if err != nil {
		if errors.Is(err, archive.ErrTooLarge) {
			return i.aside(e, m, description, data, CodeRefused)
		}
		err = fmt.Errorf("as2: the file could not be archived: %w", err)
		if errors.Is(err, archive.ErrUnavailable) {
			return retry.Later(err) // full or away, for every endpoint
		}
		return err
	}
	if string(ref) != m.SHA256 || size != m.Size {
		return i.aside(e, m, description, data, CodeDamaged)
	}
	if err := i.Record(ctx, e, m, ref, size); err != nil {
		if retry.IsPermanent(err) {
			return i.aside(e, m, description, data, CodeRefused)
		}
		return err
	}
	// The description goes first: without it, the content is only something for the janitor. The other
	// way round, a file that is recorded would be taken for a damaged one.
	if err := remove(description); err != nil {
		return err
	}
	return remove(data)
}

// aside keeps a file that will not be recorded, for a person: the partner was told that we have it.
func (i *Inbox) aside(e Endpoint, m Message, description, data, code string) error {
	folder := filepath.Join(i.Folders.setAside(), e.ID)
	if err := cmp.Or(makeFolder(i.Folders.setAside()), makeFolder(folder)); err != nil {
		return err
	}
	for _, name := range []string{data, description} {
		if err := os.Rename(name, filepath.Join(folder, filepath.Base(name))); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	if i.SetAside != nil {
		i.SetAside(e, m, code)
	}
	return nil
}
