package service

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// An endpoint takes perEndpoint deliveries at once: the next one is deferred as busy, and the
// other endpoints still have their own slots.
func TestDeliveriesToOneEndpointAreBounded(t *testing.T) {
	block := make(chan struct{})
	started := make(chan struct{}, 4)
	s := &Service{perEndpoint: 2, log: slog.New(slog.NewTextHandler(io.Discard, nil)), senders: map[string]sender{
		senderKey("test", "slow"): func(context.Context, Delivery) error { started <- struct{}{}; <-block; return nil },
		senderKey("test", "fast"): func(context.Context, Delivery) error { return nil },
	}}
	job := func(endpoint string) jobs.ClaimedJob {
		return jobs.ClaimedJob{Message: envelope(t, "33333333-3333-4333-8333-333333333333", map[string]any{
			"endpoint": endpoint, "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}
	}
	done := make(chan error, 2)
	for range 2 {
		go func() { done <- s.handle(t.Context(), job("slow"), jobs.JobContext{}) }()
		select {
		case <-started:
		case err := <-done:
			t.Fatalf("a delivery to a slow endpoint did not start: %v", err)
		}
	}
	err := s.handle(t.Context(), job("slow"), jobs.JobContext{})
	if wait, ok := retry.AfterOf(err); !errors.Is(err, jobs.ErrBusy) || !ok || wait <= 0 {
		t.Fatalf("a third delivery to a slow endpoint: %v; want it deferred", err)
	}
	if err := s.handle(t.Context(), job("fast"), jobs.JobContext{}); err != nil {
		t.Fatalf("another endpoint: %v", err)
	}
	close(block)
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if err := s.handle(t.Context(), job("slow"), jobs.JobContext{}); err != nil {
		t.Fatalf("once the slots are free: %v", err)
	}
}

// What counts as a server refused for its identity: a host key that is not the pinned one, a
// certificate that is not trusted; not the other failures of a connection.
func TestUntrustedErrors(t *testing.T) {
	for err, want := range map[error]bool{
		fmt.Errorf("connect: %w", remote.ErrHostKey):                                  true,
		&tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}:          true,
		fmt.Errorf("dial: %w", x509.HostnameError{Host: "partner.example.com"}):       true,
		fmt.Errorf("dial: %w", x509.CertificateInvalidError{Reason: x509.Expired}):    true,
		errors.New("connection refused"):                                              false,
		retry.Permanent(errors.New("ssh: unable to authenticate, attempted methods")): false,
	} {
		if untrusted(err) != want {
			t.Errorf("%v: untrusted %v", err, !want)
		}
	}
}

// A delivery that waited MaxBusyWait for a slot is no longer deferred: it fails as any other,
// its attempts counted, so that a stuck endpoint ends in dead letters a person sees.
func TestADeliveryWaitsForASlotOnlySoLong(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	started := make(chan struct{}, 1)
	s := &Service{perEndpoint: 1, log: slog.New(slog.NewTextHandler(io.Discard, nil)), senders: map[string]sender{
		senderKey("test", "stuck"): func(context.Context, Delivery) error { started <- struct{}{}; <-block; return nil },
	}}
	job := jobs.ClaimedJob{Message: envelope(t, "44444444-4444-4444-8444-444444444444", map[string]any{
		"endpoint": "stuck", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}
	go func() { _ = s.handle(t.Context(), job, jobs.JobContext{}) }()
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("the first delivery did not start")
	}
	job.EnqueuedAt = time.Now().Add(-MaxBusyWait - time.Minute)
	err := s.handle(t.Context(), job, jobs.JobContext{})
	if err == nil || errors.Is(err, jobs.ErrBusy) || retry.IsPermanent(err) {
		t.Fatalf("a delivery waiting for %v: %v; want a plain failure", MaxBusyWait, err)
	}
}
