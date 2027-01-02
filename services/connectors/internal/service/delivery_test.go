package service

import (
	"crypto/x509"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// #425: in the marker mode, a retry after a stop between the file and its marker writes the
// marker; an ERP that waits for it would never import the file otherwise.
func TestFolderRetryInMarkerModeWritesTheMissingMarker(t *testing.T) {
	dir := t.TempDir()
	a := &archive.Memory{}
	ref, _, err := a.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{archive: a}
	folder := dropfolder.Config{Dir: dir, Pickup: dropfolder.PickupMarker}
	if err := folder.Validate(); err != nil {
		t.Fatal(err)
	}
	// The first try published the file, then stopped before its marker.
	if err := os.WriteFile(filepath.Join(dir, "orders.edi"), []byte("UNH+1+ORDERS'"), 0o640); err != nil {
		t.Fatal(err)
	}
	d := Delivery{MessageID: "m-1", Endpoint: "erp", FileName: "orders.edi", Ref: string(ref)}
	for try := range 2 {
		if err := s.writeFolder(t.Context(), folder, d); err != nil {
			t.Fatalf("try %d: %v", try+1, err)
		}
		if _, err := os.Stat(filepath.Join(dir, "orders.edi.ok")); err != nil {
			t.Fatalf("try %d: the marker is missing: %v", try+1, err)
		}
	}
}

// In the stable mode there is no marker, and none appears on a retry.
func TestFolderRetryInStableModeWritesNoMarker(t *testing.T) {
	dir := t.TempDir()
	a := &archive.Memory{}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	s := &Service{archive: a}
	folder := dropfolder.Config{Dir: dir}
	if err := folder.Validate(); err != nil {
		t.Fatal(err)
	}
	d := Delivery{MessageID: "m-1", Endpoint: "erp", FileName: "orders.edi", Ref: string(ref)}
	for range 2 {
		if err := s.writeFolder(t.Context(), folder, d); err != nil {
			t.Fatal(err)
		}
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("the folder holds %d entries, want the file alone", len(entries))
	}
}

// #424: the idempotency key of a webhook and the Message-ID of a mail belong to one delivery,
// not to its message: a message that delivers two files to one endpoint sends two keys, and
// each delivery keeps its key across its retries.
func TestDeliveryKeyIsOneKeyPerDeliveredFile(t *testing.T) {
	header := Delivery{MessageID: "11111111-1111-4111-8111-111111111111", Endpoint: "erp-hook",
		FileName: "order-head.csv", Ref: strings.Repeat("a", 64)}
	lines := header
	lines.FileName, lines.Ref = "order-lines.csv", strings.Repeat("b", 64)
	if deliveryKey(header) != deliveryKey(header) {
		t.Fatal("the key of a delivery changes between its retries")
	}
	keys := map[string]bool{deliveryKey(header): true, deliveryKey(lines): true}
	other := header
	other.Endpoint = "erp-mail"
	keys[deliveryKey(other)] = true
	other = header
	other.MessageID = "22222222-2222-4222-8222-222222222222"
	keys[deliveryKey(other)] = true
	if len(keys) != 4 {
		t.Fatalf("two deliveries share a key: %v", keys)
	}
	if k := deliveryKey(header); len(k) != 64 || strings.Trim(k, "0123456789abcdef") != "" {
		t.Fatalf("key %q is not 64 hexadecimal digits", k)
	}
	// No field can run into the next one to forge another delivery's key.
	a := Delivery{MessageID: "m", Endpoint: "e1", FileName: "f", Ref: "r"}
	b := Delivery{MessageID: "m", Endpoint: "e", FileName: "1f", Ref: "r"}
	if deliveryKey(a) == deliveryKey(b) {
		t.Fatal("fields run into each other")
	}
}

func TestMailMessageIDIsTheDeliveryKey(t *testing.T) {
	a := &archive.Memory{}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	s := &Service{archive: a}
	d := Delivery{MessageID: "11111111-1111-4111-8111-111111111111", Endpoint: "erp-mail",
		FileName: "orders.edi", Ref: string(ref)}
	m, err := s.mail(t.Context(), SMTPEndpoint{SMTPConfig: email.SMTPConfig{}}, d)
	if err != nil {
		t.Fatal(err)
	}
	if m.MessageID != deliveryKey(d)+"@connectors.libredi" {
		t.Fatalf("Message-ID %q, want the delivery's key", m.MessageID)
	}
}

// #707: a failed delivery says what an operator must do about it, with the codes of the connection
// test, and never what the partner's server wrote.
func TestTheCodesOfAFailedDelivery(t *testing.T) {
	for want, err := range map[string]error{
		"HOST_KEY_MISMATCH":     fmt.Errorf("connect: %w for partner.example", remote.ErrHostKey),
		"TLS_UNTRUSTED":         fmt.Errorf("dial: %w", x509.UnknownAuthorityError{}),
		"AUTHENTICATION_FAILED": retry.Permanent(fmt.Errorf("%w: secret of the partner", remote.ErrAuthentication)),
		"FOLDER_MISSING":        retry.Permanent(fmt.Errorf("create /in/secret.edi: %w", fs.ErrNotExist)),
		"PERMISSION_DENIED":     &fs.PathError{Op: "open", Path: "/srv/secret", Err: syscall.EACCES},
		"DISK_FULL":             &fs.PathError{Op: "write", Path: "/srv/secret", Err: syscall.ENOSPC},
		"UNAVAILABLE":           fmt.Errorf("webhook: %w", webhook.StatusError{Status: 503}),
		"REJECTED":              retry.Permanent(webhook.StatusError{Status: 400}),
		"UNREACHABLE":           errors.New("dial tcp: connection refused by secret.example"),
		"WORKER_STOPPED":        &obs.PanicError{Value: "secret"},
		"UNCONFIRMED":           retry.Permanent(fmt.Errorf("%w: %w", jobs.ErrInterrupted, &obs.PanicError{Value: "secret"})),
	} {
		got := classify(err)
		if got.Code != want {
			t.Errorf("%v: %s, want %s", err, got.Code, want)
		}
		if strings.Contains(got.Message, "secret") || strings.Contains(got.Message, "example") {
			t.Errorf("%s: the message quotes the error: %s", want, got.Message)
		}
	}
	for status, text := range map[int]string{503: "HTTP 503", 429: "HTTP 429", 400: "HTTP 400"} {
		if got := classify(webhook.StatusError{Status: status}); !strings.Contains(got.Message, text) {
			t.Errorf("%d: %s", status, got.Message)
		}
	}
}
