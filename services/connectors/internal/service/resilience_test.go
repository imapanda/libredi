package service

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"sync/atomic"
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

// A delivery is given back while its endpoint is full, whatever the age of its job, and fails as
// any other, its attempts counted, once no slot of the endpoint was freed for MaxBusyWait: a
// stuck endpoint ends in dead letters a person sees. A freed slot starts the count again.
func TestADeliveryWaitsForASlotOnlySoLong(t *testing.T) {
	var clock atomic.Int64
	clock.Store(time.Now().UnixNano())
	advance := func(d time.Duration) { clock.Add(int64(d)) }
	block := make(chan struct{})
	started, finished := make(chan struct{}, 2), make(chan struct{}, 2)
	s := &Service{perEndpoint: 1, log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		now: func() time.Time { return time.Unix(0, clock.Load()) },
		senders: map[string]sender{
			senderKey("test", "stuck"): func(context.Context, Delivery) error { started <- struct{}{}; <-block; return nil },
		}}
	job := jobs.ClaimedJob{Message: envelope(t, "44444444-4444-4444-8444-444444444444", map[string]any{
		"endpoint": "stuck", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}
	hold := func() {
		t.Helper()
		go func() { _ = s.handle(t.Context(), job, jobs.JobContext{}); finished <- struct{}{} }()
		select {
		case <-started:
		case <-time.After(10 * time.Second):
			t.Fatal("the delivery holding the slot did not start")
		}
	}
	given := func(what string) time.Duration {
		t.Helper()
		err := s.handle(t.Context(), job, jobs.JobContext{})
		wait, later := retry.AfterOf(err)
		if !errors.Is(err, jobs.ErrBusy) || !later {
			t.Fatalf("%s: %v; want it given back", what, err)
		}
		return wait
	}
	hold()
	job.EnqueuedAt = time.Now().Add(-2 * time.Hour) // retried for a while, or late in a backlog
	if wait := given("an old job that meets a full endpoint"); wait < jobs.DefaultBusyDelay || wait >= 2*jobs.DefaultBusyDelay {
		t.Errorf("a first give-back waits %v, want 5 to 10 s", wait)
	}
	advance(10 * time.Minute)
	if wait := given("a job after ten minutes of a full endpoint"); wait < time.Minute || wait >= 2*time.Minute {
		t.Errorf("after ten minutes of a full endpoint, the give-back waits %v, want 1 to 2 minutes", wait)
	}
	advance(MaxBusyWait)
	if err := s.handle(t.Context(), job, jobs.JobContext{}); err == nil || errors.Is(err, jobs.ErrBusy) || retry.IsPermanent(err) {
		t.Fatalf("a delivery to an endpoint full for %v: %v; want a plain failure", MaxBusyWait, err)
	}
	block <- struct{}{} // the delivery ends: its slot is freed
	<-finished
	hold()
	given("a job once a slot was freed, the endpoint full again")
	close(block)
	<-finished
}

// A job given back waits longer the longer it has waited, a minute at most (and as much again
// at random), so a backlog of jobs that cannot go yet is not offered again every few seconds.
func TestAGivenBackJobWaitsLongerTheLongerItWaited(t *testing.T) {
	for _, c := range []struct {
		base, waited, from time.Duration
	}{
		{5 * time.Second, 0, 5 * time.Second},
		{5 * time.Second, 10 * time.Second, 5 * time.Second},
		{5 * time.Second, 5 * time.Minute, 30 * time.Second},
		{5 * time.Second, 29 * time.Minute, time.Minute},
		{2 * time.Minute, time.Minute, 2 * time.Minute}, // a base over the bound is kept
	} {
		for range 50 {
			if got := giveBackDelay(c.base, c.waited); got < c.from || got >= 2*c.from {
				t.Fatalf("base %v, waited %v: %v, want from %v to twice that", c.base, c.waited, got, c.from)
			}
		}
	}
}

// The deliveries to an endpoint that has all it may take stay in the queue, until it is stuck: they
// are then taken again and fail, so that a person sees it.
func TestBusyEndpointsAreLeftOutUntilTheyAreStuck(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	s := &Service{perEndpoint: 2, now: func() time.Time { return now }, senders: map[string]sender{
		"test/slow": nil, "test/quick": nil}}
	running := map[string]int{"test/slow": 2, "test/quick": 1, "": 4, "test/unknown": 3}
	expect := func(when string, want ...string) {
		t.Helper()
		if got := s.busyGroups(running); !slices.Equal(got, want) {
			t.Fatalf("%s: busy %q, want %q", when, got, want)
		}
	}
	take := func() (release func()) {
		t.Helper()
		release, _, ok := s.slot("test/slow")
		if !ok {
			t.Fatal("no slot")
		}
		return release
	}
	expect("two deliveries taken, not started yet", "test/slow")
	first, second := take(), take()
	expect("its two slots taken", "test/slow")
	now = now.Add(MaxBusyWait)
	expect("for as long as it may", "test/slow")
	now = now.Add(time.Second)
	expect("for longer: it is stuck")

	// One ends. Its job still runs for a moment, to be completed.
	first()
	expect("once a slot was freed", "test/slow")
	second()
	expect("and the other", "test/slow")
	// Quiet for an hour, then a burst: a healthy endpoint, whose third delivery only has to wait.
	now = now.Add(time.Hour)
	_, _ = take(), take()
	expect("full again, for a moment", "test/slow")
	if _, fullFor, ok := s.slot("test/slow"); ok || fullFor > time.Minute {
		t.Fatalf("a third delivery: %v, the endpoint full for %v", ok, fullFor)
	}
}
