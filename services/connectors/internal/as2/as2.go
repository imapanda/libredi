// Package as2 connects the AS2 gateway (infra/as2-gateway: OpenAS2, ADR 13) to the rest of Libredi.
// The gateway signs, encrypts, sends, receives and answers receipts; it has no database, no API and
// no way to the Internet. This package is everything around it:
//
//   - config.go reads the as2 endpoints and their certificates from the database, and render.go
//     writes them in the gateway's format, a folder for each version;
//   - outbound.go hands a delivery to the gateway and reads what became of it;
//   - inbound.go gives the files the gateway received to the intake;
//   - relay.go carries the gateway's requests to the partners, through the destination guard;
//   - janitor.go removes what is left behind.
//
// The two share folders and nothing else (infra/as2-gateway/README.md). Nothing here is kept in
// memory only: a replica may stop at any point, and another goes on.
package as2

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// Folders says where the gateway's folders are.
type Folders struct {
	// Exchange holds the files sent and received, on a disk.
	Exchange string
	// Config holds the partners, the certificates and our private keys, in memory (tmpfs).
	Config string
}

func (f Folders) outbox(endpointID string) string {
	return filepath.Join(f.Exchange, "outbox", endpointID)
}
func (f Folders) inbox() string    { return filepath.Join(f.Exchange, "inbox") }
func (f Folders) setAside() string { return filepath.Join(f.Exchange, "set-aside") }
func (f Folders) outcomes() string { return filepath.Join(f.Exchange, "outcomes") }
func (f Folders) relayed() string  { return filepath.Join(f.Exchange, "relayed") }
func (f Folders) state() string    { return filepath.Join(f.Exchange, "state") }
func (f Folders) outcome(delivery string) string {
	return filepath.Join(f.outcomes(), delivery+".json")
}

// maxDescription bounds the small JSON files of the gateway: an outcome, a received message.
const maxDescription = 64 << 10

// readSmall reads a small file, and refuses one that is not.
func readSmall(name string) ([]byte, error) {
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	b, err := io.ReadAll(io.LimitReader(f, maxDescription+1))
	if err == nil && len(b) > maxDescription {
		err = fmt.Errorf("%s is over %d bytes", filepath.Base(name), maxDescription)
	}
	return b, err
}

// publish writes what r gives under a hidden name of the folder, syncs it, then renames it: the
// gateway sees a whole file or none, also after a crash.
func publish(folder, name string, r io.Reader) (err error) {
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return err
	}
	hidden := filepath.Join(folder, "."+randomName())
	f, err := os.OpenFile(hidden, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(hidden)
		}
	}()
	if _, err = io.Copy(f, r); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Rename(hidden, filepath.Join(folder, name)); err != nil {
		return err
	}
	return syncFolder(folder)
}

// syncFolder puts the names of a folder on the disk.
func syncFolder(folder string) error {
	d, err := os.Open(folder)
	if err != nil {
		return err
	}
	defer func() { _ = d.Close() }()
	return d.Sync()
}

func randomName() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// remove removes a file that may be gone already.
func remove(name string) error {
	if err := os.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// older reports whether a file was last written before t; false for one that is gone.
func older(name string, t time.Time) bool {
	info, err := os.Stat(name)
	return err == nil && info.ModTime().Before(t)
}
