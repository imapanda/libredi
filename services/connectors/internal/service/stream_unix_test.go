//go:build unix

package service

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// A FIFO under the file name is not the file, and is not waited on: the delivery fails at once,
// as a conflict a person must look at, instead of holding a delivery slot for ever.
func TestWriteFolderDoesNotWaitOnAFIFO(t *testing.T) {
	a := &archive.Memory{}
	ref, _, err := a.Put(t.Context(), bytes.NewReader([]byte("UNB+UNOA:3+ORDERS'")))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "po.edi"), 0o600); err != nil {
		t.Skipf("no FIFO here: %v", err)
	}
	s := &Service{archive: a}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	d := Delivery{MessageID: "11111111-1111-4111-8111-111111111111", FileName: "po.edi", Ref: string(ref)}
	err = s.writeFolder(ctx, dropfolder.Config{Dir: dir}, d)
	if ctx.Err() != nil {
		t.Fatal("the delivery waited on the FIFO")
	}
	if !errors.Is(err, dropfolder.ErrExists) || !retry.IsPermanent(err) {
		t.Fatalf("%v; want a permanent conflict", err)
	}
}
