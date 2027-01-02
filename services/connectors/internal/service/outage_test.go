package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// #664: while an endpoint does not answer, one delivery at a time tries it, less and less often,
// and the others wait without trying, their attempts not counted: an outage of a partner with a
// thousand messages to send costs a try every few minutes, not a thousand.
func TestOneDeliveryAtATimeTriesAnEndpointThatIsDown(t *testing.T) {
	clock := time.Now()
	down, tries := true, 0
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor,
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
}

// What is not the endpoint's outage holds no other delivery back: a refusal for good, the archive
// unable to answer.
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
	if tries != 1 {
		t.Errorf("%d tries, want the first only", tries)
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

// The deliveries past their window end together once the endpoint has been down for a while: each of a
// thousand would otherwise try the dead server five times more, for days. One that waited elsewhere,
// while the connectors were stopped, is not given up for an outage that has just started.
func TestDeliveriesPastTheirWindowEndTogether(t *testing.T) {
	clock := time.Now()
	tries := 0
	answer := error(webhook.StatusError{Status: 503})
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor,
		now: func() time.Time { return clock },
		senders: map[string]sender{senderKey("test", "partner"): func(context.Context, Delivery) error {
			tries++
			return answer
		}}}
	deliver := func(enqueued time.Time) error {
		return s.handle(t.Context(), jobs.ClaimedJob{EnqueuedAt: enqueued, Message: envelope(t, "66666666-6666-4666-8666-666666666666",
			map[string]any{"endpoint": "partner", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}, jobs.JobContext{})
	}
	old := clock.Add(-DefaultRetryFor - time.Minute)
	_ = deliver(old)
	for _, sent := range []time.Time{old, {}} {
		if err := deliver(sent); !errors.Is(err, jobs.ErrBusy) {
			t.Errorf("an outage of a moment: %v, want the delivery to wait", err)
		}
	}
	for range int(endAfter / time.Minute) {
		clock = clock.Add(time.Minute)
		_ = deliver(clock) // a recent one tries the endpoint when it is time to
	}
	s.outages.failed(senderKey("test", "partner"), clock, answer) // and has just failed
	tries = 0
	for _, sent := range []time.Time{old, {}} {
		for range 100 {
			err := deliver(sent)
			if !retry.IsPermanent(err) || errors.Is(err, jobs.ErrBusy) {
				t.Fatalf("past its window, the endpoint down for long: %v, want the delivery to end", err)
			}
			if code := classify(err).Code; code != "UNAVAILABLE" {
				t.Fatalf("code %s, want that of the last try", code)
			}
		}
	}
	if tries != 0 {
		t.Errorf("%d tries of the deliveries that end, want none", tries)
	}
	// Not while one tries the endpoint, which may answer.
	later := clock.Add(time.Hour)
	_, probe := s.outages.turn(senderKey("test", "partner"), later)
	clock, later = later, clock
	if err := deliver(old); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("past its window, while another delivery tries the endpoint: %v, want it to wait", err)
	}
	s.outages.tried(probe)
	clock = later
	if err := deliver(clock); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("a recent delivery: %v, want it to wait", err)
	}
	// Any other failure of the connection has the code of a server out of reach.
	s.outages.failed(senderKey("test", "partner"), clock, errors.New("put /in/other.edi: connection refused"))
	err := deliver(old)
	if code := classify(err).Code; code != "UNREACHABLE" {
		t.Errorf("code %s", code)
	}
	if strings.Contains(err.Error(), "other.edi") {
		t.Errorf("the reason names the file of another message: %v", err)
	}
}

// The try of an endpoint that is down makes one connection, and the others wait until it is over,
// however long it takes: a server that drops packets would otherwise hold each slot for minutes.
func TestTheTryOfAnEndpointThatIsDownIsShared(t *testing.T) {
	clock := time.Now()
	var mu sync.Mutex
	connections := 0
	started, goOn := make(chan struct{}, 10), make(chan error)
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor, perEndpoint: 2,
		now: func() time.Time { mu.Lock(); defer mu.Unlock(); return clock },
		senders: map[string]sender{senderKey("test", "partner"): func(ctx context.Context, _ Delivery) error {
			_, err := retry.Do(ctx, retry.Policy{MaxAttempts: 5, Initial: 1, Max: 1}, func(context.Context, int) error {
				connections++
				started <- struct{}{}
				return <-goOn
			})
			return err
		}}}
	later := func(d time.Duration) { mu.Lock(); defer mu.Unlock(); clock = clock.Add(d) }
	deliver := func() error {
		return s.handle(t.Context(), jobs.ClaimedJob{EnqueuedAt: clock, Message: envelope(t, "66666666-6666-4666-8666-666666666666",
			map[string]any{"endpoint": "partner", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}, jobs.JobContext{})
	}
	try := func() chan error {
		done := make(chan error, 1)
		go func() {
			defer func() {
				if p := recover(); p != nil { // as the consumer does
					done <- fmt.Errorf("panic: %v", p)
				}
			}()
			done <- deliver()
		}()
		<-started
		return done
	}
	s.outages.failed(senderKey("test", "partner"), clock, errors.New("no route"))
	for name, outcome := range map[string]error{"a failure": errors.New("i/o timeout"), "the archive, which says nothing of it": archive.ErrUnavailable} {
		connections = 0
		later(time.Hour)
		probe := try()
		for range 3 {
			later(4 * time.Minute)
			if err := deliver(); !errors.Is(err, jobs.ErrBusy) {
				t.Fatalf("%s: a delivery while another tries the endpoint: %v, want it to wait", name, err)
			}
		}
		goOn <- outcome
		if err := <-probe; !errors.Is(err, outcome) {
			t.Fatalf("%s: %v", name, err)
		}
		if connections != 1 {
			t.Errorf("%s: %d connections for one try, want 1", name, connections)
		}
	}
	// A handler that never returns does not hold the others back for ever, and the end of its try, if
	// it comes, is not that of the one that followed it.
	key := senderKey("test", "partner")
	later(time.Hour)
	_, hung := s.outages.turn(key, s.now())
	later(deliveryTimeout)
	second := try()
	s.outages.tried(hung)
	if err := deliver(); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("a delivery while the second one tries the endpoint: %v, want it to wait", err)
	}
	goOn <- nil
	if err := <-second; err != nil {
		t.Error(err)
	}
	// The server answers again: nobody waits any more.
	last := try()
	goOn <- nil
	if err := <-last; err != nil {
		t.Error(err)
	}
}

// A delivery cut at the limit of any delivery says that the endpoint hangs; one cut because the
// service stops says nothing of it.
func TestADeliveryCutAtItsLimitIsAnOutage(t *testing.T) {
	for cause, down := range map[error]bool{jobs.ErrTimeout: true, errors.New("stopping"): false} {
		s := &Service{}
		ctx, cancel := context.WithCancelCause(t.Context())
		cancel(cause)
		s.outcome(ctx, "test", "partner", ctx.Err())
		if wait, _ := s.outages.turn(senderKey("test", "partner"), time.Now()); wait > 0 != down {
			t.Errorf("%v: the next delivery waits %v", cause, wait)
		}
	}
}

// An endpoint nobody delivers to any more is not taken as down for ever: its server may be back for
// long, and no delivery tries it.
func TestAnOutageNoDeliveryTriesIsForgotten(t *testing.T) {
	clock := time.Now()
	var o outages
	o.failed("test/partner", clock, errors.New("connection refused"))
	for _, step := range []struct {
		after time.Duration
		kept  bool
	}{{20 * time.Minute, true}, {time.Hour, false}} {
		clock = clock.Add(step.after)
		o.forget(clock)
		if _, kept := o.down["test/partner"]; kept != step.kept {
			t.Errorf("after %v more: kept %v", step.after, kept)
		}
	}
}

// Servers that hang hold a worker for minutes at each try. However many they are, half of the workers
// are left for the endpoints that answer.
func TestEndpointsThatHangLeaveWorkersForTheOthers(t *testing.T) {
	cfg := &Config{ReplicaID: "r1", ArchiveDir: t.TempDir(), CertificateCheck: &CertCheckConfig{Off: true},
		Intake: &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"}}
	for concurrency, most := range map[int]int{0: jobs.DefaultConcurrency / 2, 1: 1, 16: 8} {
		cfg.Deliver = &DeliverConfig{Concurrency: concurrency}
		s, err := New(t.Context(), cfg, func(string) string { return "token" }, slog.New(slog.DiscardHandler), Options{Queue: &jobs.Memory{}})
		if err != nil {
			t.Fatal(err)
		}
		if s.outages.most != most {
			t.Errorf("concurrency %d: %d tries at once, want %d", concurrency, s.outages.most, most)
		}
	}
	clock := time.Now()
	o := outages{most: 2}
	for i := range 10 {
		o.failed(fmt.Sprint("hangs/", i), clock, errors.New("i/o timeout"))
	}
	clock = clock.Add(time.Hour)
	var tries []*probe
	for i := range 10 {
		switch wait, try := o.turn(fmt.Sprint("hangs/", i), clock); {
		case try != nil:
			tries = append(tries, try)
		case wait < minWait:
			t.Errorf("endpoint %d: waits %v", i, wait)
		}
	}
	if len(tries) != 2 {
		t.Fatalf("%d endpoints tried at once, want 2", len(tries))
	}
	if wait, try := o.turn("answers/0", clock); wait != 0 || try != nil {
		t.Errorf("an endpoint that answers waits %v", wait)
	}
	o.tried(tries[0])
	if _, try := o.turn("hangs/9", clock); try == nil {
		t.Error("the next one is not tried once a try is over")
	}
}

// An answer 500 may be the file's: an ERP that fails on one order takes the others. Several in a row
// are the server's, as any other failure that may pass is at once.
func TestAnAnswer500MayBeTheFiles(t *testing.T) {
	clock := time.Now()
	var answer error
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor, now: func() time.Time { return clock },
		senders: map[string]sender{senderKey("test", "erp"): func(context.Context, Delivery) error { return answer }}}
	deliver := func(with error) error {
		answer = with
		return s.handle(t.Context(), jobs.ClaimedJob{EnqueuedAt: clock, Message: envelope(t, "66666666-6666-4666-8666-666666666666",
			map[string]any{"endpoint": "erp", "fileName": "po.csv", "archiveSha256": fmt.Sprintf("%064d", 0)})}, jobs.JobContext{})
	}
	failed := error(webhook.StatusError{Status: 500})
	for range 5 {
		for range maxStrikes - 1 {
			if err := deliver(failed); !errors.Is(err, failed) {
				t.Fatalf("an order the ERP fails on: %v, want it tried", err)
			}
		}
		if err := deliver(nil); err != nil {
			t.Fatalf("the next order: %v", err)
		}
	}
	for range maxStrikes {
		_ = deliver(failed)
	}
	if err := deliver(nil); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("after %d in a row: %v, want the delivery to wait", maxStrikes, err)
	}
	clock = clock.Add(time.Hour)
	if err := deliver(nil); err != nil {
		t.Fatalf("the try of the endpoint: %v", err)
	}
	_ = deliver(webhook.StatusError{Status: 503})
	if err := deliver(nil); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("after one answer 503: %v, want the delivery to wait", err)
	}
}

// A mail server that takes a mail and does not say so ends that delivery, for a person to look at. The
// next mails wait for it, as they would each be sent to their end for the same silence; and they end as
// mails that were not sent.
func TestAMailServerThatStaysSilentIsDown(t *testing.T) {
	clock := time.Now()
	s := &Service{log: slog.New(slog.NewTextHandler(io.Discard, nil)), retryFor: DefaultRetryFor, now: func() time.Time { return clock },
		senders: map[string]sender{senderKey("test", "partner-mail"): func(context.Context, Delivery) error {
			return retry.Permanent(email.ErrUnconfirmed)
		}}}
	deliver := func(sent time.Time) error {
		return s.handle(t.Context(), jobs.ClaimedJob{EnqueuedAt: sent, Message: envelope(t, "66666666-6666-4666-8666-666666666666",
			map[string]any{"endpoint": "partner-mail", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})}, jobs.JobContext{})
	}
	old := clock.Add(-2 * DefaultRetryFor)
	if err := deliver(clock); classify(err).Code != "UNCONFIRMED" || !retry.IsPermanent(err) {
		t.Fatalf("the first mail: %v", err)
	}
	if err := deliver(clock); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("the next one: %v, want it to wait", err)
	}
	s.outages.down[senderKey("test", "partner-mail")].since = clock.Add(-endAfter)
	if err := deliver(old); !retry.IsPermanent(err) || classify(err).Code != "UNREACHABLE" {
		t.Errorf("one that waited for too long: %v, code %s, want that of a mail not sent", err, classify(err).Code)
	}
}

// brokenArchive is an archive whose disk fails.
type brokenArchive struct{ archive.Archive }

func (brokenArchive) Get(context.Context, archive.Ref) (io.ReadCloser, error) {
	return nil, syscall.EIO
}

// The archive that fails is no outage of the endpoint the file goes to.
func TestAnArchiveThatFailsIsNotTheEndpoints(t *testing.T) {
	s := &Service{archive: brokenArchive{}}
	_, err := s.open(t.Context(), strings.Repeat("a", 64))
	if !errors.Is(err, archive.ErrUnavailable) || !errors.Is(err, syscall.EIO) || retry.IsPermanent(err) {
		t.Fatalf("got %v", err)
	}
	s.outcome(t.Context(), "test", "erp", err)
	if wait, _ := s.outages.turn(senderKey("test", "erp"), time.Now()); wait != 0 {
		t.Errorf("the next delivery waits %v", wait)
	}
}
