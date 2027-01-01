package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// #664: while an endpoint does not answer, one delivery at a time tries it, less and less often,
// and the others wait without trying, their attempts not counted: an outage of a partner with a
// thousand messages to send costs a try every few minutes, not a thousand.
func TestOneDeliveryAtATimeTriesAnEndpointThatIsDown(t *testing.T) {
	clock := time.Now()
	down, tries := true, 0
	registry := obs.NewRegistry()
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor, metrics: newServiceMetrics(registry),
		now: func() time.Time { return clock },
		senders: map[string]sender{
			senderKey("test", "partner"): func(context.Context, Delivery) error {
				tries++
				if down {
					return errors.New("connection refused")
				}
				return nil
			},
			senderKey("test", "erp"): func(context.Context, Delivery) error { return nil },
		}}
	sent := clock
	deliver := func(endpoint string) error {
		return s.handle(t.Context(), jobs.ClaimedJob{EnqueuedAt: sent, Message: envelope(t, "55555555-5555-4555-8555-555555555555",
			map[string]any{"endpoint": endpoint, "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}, jobs.JobContext{})
	}
	gauge := `libredi_connector_endpoint_unreachable{endpoint="partner",environment="test"} `
	// Twelve hours of an outage, with three deliveries offered every minute.
	waits := 0
	for range 12 * 60 {
		for range 3 {
			err := deliver("partner")
			if wait, later := retry.AfterOf(err); errors.Is(err, jobs.ErrBusy) {
				if !later || wait <= 0 || wait > 15*time.Minute {
					t.Fatalf("a delivery waits %v", wait)
				}
				waits++
			} else if err == nil {
				t.Fatal("delivered to an endpoint that is down")
			}
		}
		clock = clock.Add(time.Minute)
	}
	if tries < 60 || tries > 170 { // every 5 to 10 minutes, once the outage lasts
		t.Errorf("%d tries in twelve hours, and %d waits", tries, waits)
	}
	if text := registry.Render(); !strings.Contains(text, gauge+"1") {
		t.Errorf("the gauge does not say that the endpoint is down:\n%s", text)
	}
	if err := deliver("erp"); err != nil {
		t.Errorf("another endpoint: %v", err)
	}
	// Back up: the next try goes through, and then every delivery.
	down = false
	clock = clock.Add(11 * time.Minute)
	for range 3 {
		if err := deliver("partner"); err != nil {
			t.Fatalf("once the endpoint is back: %v", err)
		}
	}
	if text := registry.Render(); !strings.Contains(text, gauge+"0") {
		t.Errorf("the gauge still says that the endpoint is down:\n%s", text)
	}
}

// What is not the endpoint's outage holds no other delivery back: a refusal for good, the archive
// unable to answer. And a job older than the window does not wait for the endpoint: it is tried,
// so that it ends.
func TestWhatIsNotAnOutage(t *testing.T) {
	clock := time.Now()
	var answer error
	tries := 0
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor,
		now:     func() time.Time { return clock },
		senders: map[string]sender{senderKey("test", "partner"): func(context.Context, Delivery) error { tries++; return answer }}}
	deliver := func(age time.Duration) error {
		return s.handle(t.Context(), jobs.ClaimedJob{EnqueuedAt: clock.Add(-age), Message: envelope(t, "66666666-6666-4666-8666-666666666666",
			map[string]any{"endpoint": "partner", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}, jobs.JobContext{})
	}
	refusal := retry.Permanent(errors.New("conflict"))
	for _, err := range []error{refusal, fmt.Errorf("read: %w", archive.ErrUnavailable)} {
		answer, tries = err, 0
		for range 2 {
			if got := deliver(0); !errors.Is(got, err) {
				t.Fatalf("%v: got %v", err, got)
			}
		}
		if tries != 2 {
			t.Errorf("%v: %d tries, want each delivery tried", err, tries)
		}
	}
	answer, tries = errors.New("connection refused"), 0
	_ = deliver(0)
	if err := deliver(0); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("a delivery right after a failure: %v, want it to wait", err)
	}
	if err := deliver(DefaultRetryFor + time.Minute); errors.Is(err, jobs.ErrBusy) || err == nil {
		t.Errorf("a delivery past its window: %v, want it tried", err)
	}
	if tries != 2 {
		t.Errorf("%d tries, want the first and the old one", tries)
	}
	// A server that refuses a file answers: the outage is over, and the next delivery is tried.
	answer = refusal
	clock = clock.Add(time.Hour)
	if err := deliver(0); !errors.Is(err, refusal) {
		t.Fatalf("the try after the outage: %v", err)
	}
	if err := deliver(0); !errors.Is(err, refusal) {
		t.Errorf("a delivery after the server answered: %v, want it tried", err)
	}
}

// An endpoint nobody delivers to any more is not said to be down for ever: its server may be back
// for long, and no delivery tries it.
func TestAnOutageNoDeliveryTriesIsForgotten(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	registry := obs.NewRegistry()
	s := &Service{metrics: newServiceMetrics(registry), now: func() time.Time { return clock }}
	s.outcome(t.Context(), "test", "partner", errors.New("connection refused"))
	gauge := `libredi_connector_endpoint_unreachable{endpoint="partner",environment="test"} `
	for _, step := range []struct {
		after time.Duration
		value string
	}{{20 * time.Minute, "1"}, {time.Hour, "0"}} {
		clock = clock.Add(step.after)
		s.forgetOutages()
		if text := registry.Render(); !strings.Contains(text, gauge+step.value) {
			t.Errorf("after %v more, want %s in:\n%s", step.after, step.value, text)
		}
	}
}

// #650: an endpoint that refuses its poller for good is said to be off, and is tried again after a
// pause rather than never; the gauges say when it was last polled without an error.
func TestAnEndpointThatRefusesItsPollerIsTriedAgain(t *testing.T) {
	registry := obs.NewRegistry()
	clock := time.Unix(1_800_000_000, 0)
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), metrics: newServiceMetrics(registry),
		refusedPause: time.Millisecond, now: func() time.Time { return clock }}
	has := func(line string) {
		t.Helper()
		if text := registry.Render(); !strings.Contains(text, line+"\n") {
			t.Errorf("no %s in:\n%s", line, text)
		}
	}
	const labels = `{endpoint="partner",environment="test"} `
	polled := s.source("partner", "test", 5*time.Minute)
	has("libredi_connector_poll_interval_seconds" + labels + "300")
	has("libredi_connector_last_poll_timestamp_seconds" + labels + "1.8e+09")
	runs := 0
	ctx, cancel := context.WithCancel(t.Context())
	s.keepPolling(ctx, "partner", "test", func(ctx context.Context) error {
		if runs++; runs < 3 {
			return retry.Permanent(errors.New("ssh: unable to authenticate"))
		}
		has("libredi_connector_endpoint_disabled" + labels + "1")
		clock = clock.Add(time.Hour)
		polled(nil)
		has("libredi_connector_endpoint_disabled" + labels + "0")
		has("libredi_connector_last_poll_timestamp_seconds" + labels + "1.8000036e+09")
		cancel()
		return nil
	})
	// Another replica polls the endpoint, or a file of it fails: it is no longer refused.
	for _, err := range []error{lease.ErrHeld, errors.New("a file could not be read")} {
		s.metrics.disabled.Set(1, "partner", "test")
		polled(err)
		has("libredi_connector_endpoint_disabled" + labels + "0")
	}
	polled(retry.Permanent(errors.New("refused again")))
	has("libredi_connector_endpoint_disabled" + labels + "0") // keepPolling says it
	if runs != 3 {
		t.Errorf("%d runs, want the two refused and the one that went through", runs)
	}
}

// At most pollConcurrency endpoints are polled at once; the others wait for their turn, and stop
// waiting when the service stops.
func TestPollsTakeTurns(t *testing.T) {
	s := &Service{polling: make(chan struct{}, 2)}
	first, err := s.turn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.turn(t.Context()); err != nil {
		t.Fatal(err)
	}
	stopping, stop := context.WithCancel(t.Context())
	waited := make(chan error, 1)
	go func() { _, err := s.turn(stopping); waited <- err }()
	select {
	case err := <-waited:
		t.Fatalf("a third poll did not wait: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	stop()
	if err := <-waited; !errors.Is(err, context.Canceled) {
		t.Fatalf("the service stopping: %v", err)
	}
	go func() { _, err := s.turn(t.Context()); waited <- err }()
	first()
	if err := <-waited; err != nil {
		t.Fatalf("once a turn ended: %v", err)
	}
}
