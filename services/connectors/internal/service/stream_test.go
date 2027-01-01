package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// generated is size bytes of an interchange made as it is read: a test that streams it holds
// none of it.
func generated(size int64) io.Reader {
	chunk := bytes.Repeat([]byte("LIN+1++4000862141404:SRS'"), 2000)
	return io.LimitReader(&repeated{chunk: chunk}, size)
}

type repeated struct {
	chunk []byte
	at    int
}

func (r *repeated) Read(p []byte) (int, error) {
	n := 0
	for n < len(p) {
		c := copy(p[n:], r.chunk[r.at:])
		n += c
		r.at = (r.at + c) % len(r.chunk)
	}
	return n, nil
}

// allocated is how many bytes f allocates, all goroutines together.
func allocated(f func()) uint64 {
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	f()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// A delivery to a drop folder streams the archived file: delivering 40 MiB, then finding it
// already there on a retry, each allocate a few MiB at most.
func TestWriteFolderStreamsTheArchivedFile(t *testing.T) {
	const size = 40 << 20
	a := &archive.Filesystem{Root: t.TempDir()}
	ref, n, err := a.Put(t.Context(), generated(size))
	if err != nil || n != size {
		t.Fatalf("archive: %d, %v", n, err)
	}
	s := &Service{archive: a}
	folder := dropfolder.Config{Dir: t.TempDir()}
	d := Delivery{MessageID: "11111111-1111-4111-8111-111111111111", FileName: "big.edi", Ref: string(ref)}
	for _, attempt := range []string{"the delivery", "the retry that finds it there"} {
		var err error
		if alloc := allocated(func() { err = s.writeFolder(t.Context(), folder, d) }); alloc > 8<<20 {
			t.Fatalf("%s of %d MiB allocated %d MiB: the file is held, not streamed", attempt, size>>20, alloc>>20)
		}
		if err != nil {
			t.Fatalf("%s: %v", attempt, err)
		}
	}
	f, err := os.Open(filepath.Join(folder.Dir, "big.edi"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil || hex.EncodeToString(h.Sum(nil)) != string(ref) {
		t.Fatalf("the file delivered is not the archived one: %v", err)
	}
}

// Another file under the name, of another size or other bytes, is a conflict a person must
// look at; it is told apart without being read whole.
func TestWriteFolderRefusesAnotherFileUnderTheName(t *testing.T) {
	a := &archive.Memory{}
	ref, _, err := a.Put(t.Context(), bytes.NewReader([]byte("UNB+UNOA:3+ORDERS'")))
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{archive: a}
	d := Delivery{MessageID: "11111111-1111-4111-8111-111111111111", FileName: "po.edi", Ref: string(ref)}
	for name, there := range map[string]string{"shorter": "UNB'", "same size": "UNB+UNOA:3+INVOIC'"} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "po.edi"), []byte(there), 0o600); err != nil {
			t.Fatal(err)
		}
		err := s.writeFolder(t.Context(), dropfolder.Config{Dir: dir}, d)
		if !errors.Is(err, dropfolder.ErrExists) || !retry.IsPermanent(err) {
			t.Errorf("%s: %v; want a permanent conflict", name, err)
		}
	}
	// The archive no longer has the file: permanent too, nothing written.
	dir := t.TempDir()
	d.Ref = string(bytes.Repeat([]byte("a"), 64))
	if err := s.writeFolder(context.Background(), dropfolder.Config{Dir: dir}, d); !retry.IsPermanent(err) {
		t.Errorf("a file the archive does not have: %v", err)
	}
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Errorf("left in the folder: %v", left)
	}
}

// A delivery to a webhook streams the archived file, and carries the key of the delivery
// (#424), not the message's: merging #459 (environments) and #490 (streaming) must keep both.
// A body held whole would allocate the file's 40 MiB; the message id as key would let a
// receiver drop the second file of a message.
func TestAWebhookDeliveryStreamsWithTheKeyOfTheDelivery(t *testing.T) {
	const size = 40 << 20
	a := &archive.Filesystem{Root: t.TempDir()}
	ref, _, err := a.Put(t.Context(), generated(size))
	if err != nil {
		t.Fatal(err)
	}
	var keys []string
	var got atomic.Int64
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		got.Store(n)
		mu.Lock()
		keys = append(keys, r.Header.Get(webhook.HeaderIdempotency))
		mu.Unlock()
	}))
	defer srv.Close()
	s := &Service{archive: a, senders: map[string]sender{}, log: slog.New(slog.DiscardHandler)}
	e := Endpoint{Name: "erp-hook", Kind: KindWebhook, Webhook: &webhook.Config{URL: srv.URL, AllowHTTP: true,
		Secret: secret.Ref{Env: "HOOK_SECRET"}}}
	if err := s.addEndpoint(e, "test", func(string) string { return "hook-secret" }, nil, &lease.Memory{}, "r1"); err != nil {
		t.Fatal(err)
	}
	d := Delivery{MessageID: "11111111-1111-4111-8111-111111111111", Endpoint: "erp-hook", FileName: "orders.edi", Ref: string(ref)}
	if alloc := allocated(func() { err = s.senders[senderKey("test", "erp-hook")](t.Context(), d) }); alloc > 8<<20 {
		t.Fatalf("a webhook of %d MiB allocated %d MiB: the file is held, not streamed", size>>20, alloc>>20)
	}
	if err != nil || got.Load() != size {
		t.Fatalf("delivery: %v, the receiver got %d bytes", err, got.Load())
	}
	if len(keys) != 1 || keys[0] != deliveryKey(d) {
		t.Fatalf("Idempotency-Key %v; want the key of the delivery %s", keys, deliveryKey(d))
	}
	if m, err := s.mail(t.Context(), SMTPEndpoint{To: []string{"erp@example.com"}}, d); err != nil || m.MessageID != deliveryKey(d)+"@connectors.libredi" {
		t.Fatalf("mail Message-ID %q (%v); want the key of the delivery", m.MessageID, err)
	}
}
