package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-smtp"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// How a delivery ends (#610): every one that is given up fails its message with a code a person
// can act on, one that runs again can be told apart by its receiver, and one that runs when the
// service stops is given back.

var noLog = slog.New(slog.NewTextHandler(io.Discard, nil))

// The code of a failed delivery is what the console shows and the alerts say: each cause has its
// own, whatever wraps it.
func TestEveryFailureOfADeliveryHasItsCode(t *testing.T) {
	for _, tc := range []struct {
		code string
		err  error
	}{
		{"WORKER_STOPPED", jobs.ErrPoison},
		{"UNKNOWN_ENDPOINT", fmt.Errorf("%w: %q", errUnknownEndpoint, "erp")},
		{"WRONG_ENVIRONMENT", fmt.Errorf("%w: %q", errWrongEnvironment, "erp")},
		{"INVALID_JOB", fmt.Errorf("%w: payload", errInvalidJob)},
		{"FILE_UNAVAILABLE", fmt.Errorf("open: %w", archive.ErrNotFound)},
		{"FILE_UNAVAILABLE", fmt.Errorf("read: %w", archive.ErrCorrupted)},
		{"DESTINATION_FORBIDDEN", fmt.Errorf("dial: %w", egress.ErrForbidden)},
		{"NOT_TEXT", fmt.Errorf("mail: %w", email.ErrNotText)},
		{"CONFLICT", fmt.Errorf("push: %w", remote.ErrConflict)},
		{"CONFLICT", fmt.Errorf("write: %w", dropfolder.ErrExists)},
		{"REJECTED", fmt.Errorf("webhook: %w", webhook.StatusError{Status: http.StatusBadRequest})},
		{"REJECTED", errors.New("the destination's own refusal")},
		{"UNREACHABLE", errors.New("connection refused")},
	} {
		// A cause that will not change reaches the result marked permanent; the code is the same.
		permanent := classify(retry.Permanent(tc.err))
		if want := tc.code; want != "UNREACHABLE" && permanent.Code != want {
			t.Errorf("%v, permanent: %s, want %s", tc.err, permanent.Code, want)
		}
		if tc.code == "REJECTED" && !errors.As(tc.err, new(webhook.StatusError)) {
			continue // only its permanence says it was refused
		}
		got := classify(tc.err)
		if got.Code != tc.code {
			t.Errorf("%v: %s, want %s", tc.err, got.Code, tc.code)
		}
		if got.Message == "" || strings.Contains(got.Message, tc.err.Error()) {
			t.Errorf("%v: the message %q is not a generic text", tc.err, got.Message)
		}
	}
}

// failedResult takes the only result of the queue, checks it against the contract and returns
// the code of its failure.
func failedResult(t *testing.T, q jobs.Queue, messageID string) string {
	t.Helper()
	got, err := q.Claim(t.Context(), ResultQueue, 10, time.Minute)
	if err != nil || len(got) != 1 {
		t.Fatalf("%d results, %v; want exactly one", len(got), err)
	}
	var env struct {
		Type      string          `json:"type"`
		MessageID string          `json:"messageId"`
		Payload   json.RawMessage `json:"payload"`
	}
	var payload struct {
		Outcome string `json:"outcome"`
		Error   struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	var any any
	if err := errors.Join(json.Unmarshal(got[0].Message, &env), json.Unmarshal(env.Payload, &payload), json.Unmarshal(env.Payload, &any)); err != nil {
		t.Fatal(err)
	}
	if err := resultSchema(t).Validate(any); err != nil {
		t.Fatalf("the result %s does not match the contract: %v", env.Payload, err)
	}
	if env.Type != ResultJobType || env.MessageID != messageID || payload.Outcome != "failed" {
		t.Fatalf("result %s, want the failure of message %s", got[0].Message, messageID)
	}
	return payload.Error.Code
}

// A delivery given up, after its last attempt or because it kept stopping its worker, fails its
// message: one dead letter, with one failed result. Without the result, the message would stay
// "mapped" and nobody would know.
func TestADeliveryGivenUpFailsItsMessageOnce(t *testing.T) {
	const message = "55555555-5555-4555-8555-555555555555"
	for name, tc := range map[string]struct {
		deaths, sends int
		code          string
	}{
		"after its last attempt":         {0, 3, "UNREACHABLE"},
		"as it kept stopping its worker": {3, 0, "WORKER_STOPPED"},
	} {
		t.Run(name, func(t *testing.T) {
			var clock atomic.Int64
			clock.Store(time.Now().UnixNano())
			now := func() time.Time { return time.Unix(0, clock.Load()) }
			q := &jobs.Memory{Now: now}
			job := envelope(t, message, map[string]any{"endpoint": "partner", "fileName": "po.edi", "archiveSha256": fmt.Sprintf("%064d", 0)})
			if _, err := q.Send(t.Context(), DefaultQueue, job, 0); err != nil {
				t.Fatal(err)
			}
			for range tc.deaths { // workers that died holding it
				if got, err := q.Claim(t.Context(), DefaultQueue, 1, time.Second); err != nil || len(got) != 1 {
					t.Fatalf("claimed %d, %v", len(got), err)
				}
				clock.Add(int64(2 * time.Second))
			}
			var sends atomic.Int32
			s := &Service{log: noLog, now: now, senders: map[string]sender{
				senderKey("test", "partner"): func(context.Context, Delivery) error {
					sends.Add(1)
					return errors.New("connection refused")
				}}}
			c, err := jobs.NewConsumer(jobs.Options{Queue: q, Queues: []string{DefaultQueue}, Handler: s.handle, Result: s.result,
				MaxAttempts: 3, Poll: 5 * time.Millisecond, Backoff: func(int) time.Duration { return 0 }, Logger: noLog,
				Lease: 24 * time.Hour}) // the time below goes by while a job runs too
			if err != nil {
				t.Fatal(err)
			}
			c.Start()
			defer c.Stop(time.Second)
			eventually(t, "the dead letter", func() bool {
				clock.Add(int64(time.Minute)) // a delivery waits for an endpoint that is down between two tries
				return len(q.Dead(DefaultQueue)) == 1
			})
			if int(sends.Load()) != tc.sends {
				t.Errorf("sent %d times, want %d", sends.Load(), tc.sends)
			}
			if code := failedResult(t, q, message); code != tc.code {
				t.Errorf("code %s, want %s", code, tc.code)
			}
		})
	}
}

// interrupted is a queue whose first completion is lost with its replica, after the delivery: the
// job comes back.
type interrupted struct {
	*jobs.Memory
	lost atomic.Bool
}

func (q *interrupted) Complete(ctx context.Context, c jobs.Claim, then ...jobs.Outgoing) (bool, error) {
	if q.lost.CompareAndSwap(false, true) {
		_, err := q.Extend(ctx, c, 0) // its lease ends, as it does for a replica that died
		return false, err
	}
	return q.Memory.Complete(ctx, c, then...)
}

// mailbox is an SMTP server that keeps the Message-ID of the mails it accepts.
type mailbox struct {
	mu  sync.Mutex
	ids []string
}

func (m *mailbox) NewSession(*smtp.Conn) (smtp.Session, error) { return m, nil }
func (m *mailbox) Mail(string, *smtp.MailOptions) error        { return nil }
func (m *mailbox) Rcpt(string, *smtp.RcptOptions) error        { return nil }
func (m *mailbox) Reset()                                      {}
func (m *mailbox) Logout() error                               { return nil }
func (m *mailbox) Data(r io.Reader) error {
	received, err := mail.ReadMessage(r)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ids = append(m.ids, received.Header.Get("Message-Id"))
	_, err = io.Copy(io.Discard, received.Body)
	return err
}
func (m *mailbox) seen() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.ids...)
}

// running starts the service on the queue, with an archive of one file, and returns its
// reference and the function that stops it.
func running(t *testing.T, queue jobs.Queue, grace time.Duration, endpoint Endpoint) (ref archive.Ref, stop func()) {
	t.Helper()
	endpoint.Environment = "test"
	svc, err := New(t.Context(), &Config{ReplicaID: "r1", ArchiveDir: filepath.Join(t.TempDir(), "archive"),
		Deliver: &DeliverConfig{}, Endpoints: []Endpoint{endpoint}},
		func(string) string { return "a-secret" }, noLog, Options{Queue: queue})
	if err != nil {
		t.Fatal(err)
	}
	ref, _, err = svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, grace); close(done) }()
	stop = func() {
		t.Helper()
		cancel()
		select {
		case <-done:
		case <-time.After(30 * time.Second):
			t.Fatal("the service did not stop")
		}
	}
	return ref, stop
}

// A replica that dies between a delivery and its completion makes the delivery run again. Only
// the receiver can drop the second one: it must carry what the first one carried. A mail is not
// sent a second time: its message fails, and a person asks the recipient.
func TestADeliveryRunAgainCarriesTheSameKey(t *testing.T) {
	var keysMu sync.Mutex
	var keys []string
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		keysMu.Lock()
		defer keysMu.Unlock()
		keys = append(keys, r.Header.Get(webhook.HeaderIdempotency))
	}))
	defer hook.Close()
	relay := &mailbox{}
	server := smtp.NewServer(relay)
	server.Domain = "localhost"
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	defer func() { _ = server.Close() }()

	for name, tc := range map[string]struct {
		endpoint Endpoint
		seen     func() []string
		want     func(key string) string
		times    int // that the receiver gets it
		failed   int
	}{
		"webhook": {
			Endpoint{Name: "erp", Kind: KindWebhook, Webhook: &webhook.Config{URL: hook.URL, AllowHTTP: true, Secret: secret.Ref{Env: "S"}}},
			func() []string { keysMu.Lock(); defer keysMu.Unlock(); return append([]string(nil), keys...) },
			func(key string) string { return key },
			2, 0,
		},
		"mail": {
			Endpoint{Name: "erp", Kind: KindSMTP, SMTP: &SMTPEndpoint{To: []string{"orders@partner.test"}, SMTPConfig: email.SMTPConfig{
				From: "edi@libredi.test", Server: email.Server{Host: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port, TLS: email.TLSNone}}}},
			relay.seen,
			func(key string) string { return "<" + key + "@connectors.libredi>" },
			1, 1,
		},
	} {
		t.Run(name, func(t *testing.T) {
			const message = "66666666-6666-4666-8666-666666666666"
			q := &interrupted{Memory: &jobs.Memory{}}
			ref, stop := running(t, q, time.Second, tc.endpoint)
			defer stop()
			if _, err := q.Send(t.Context(), DefaultQueue, envelope(t, message, map[string]any{
				"endpoint": "erp", "fileName": "po.edi", "archiveSha256": string(ref)}), 0); err != nil {
				t.Fatal(err)
			}
			eventually(t, "the job claimed again and ended", func() bool {
				s, _ := q.Stats(t.Context(), DefaultQueue)
				return q.lost.Load() && s.Depth == 0 && s.InFlight == 0
			})
			want := tc.want(deliveryKey(Delivery{MessageID: message, Endpoint: "erp", FileName: "po.edi", Ref: string(ref)}))
			if seen := tc.seen(); !slices.Equal(seen, slices.Repeat([]string{want}, tc.times)) {
				t.Fatalf("the receiver saw %q, want %q %d times", seen, want, tc.times)
			}
			if dead := q.Dead(DefaultQueue); len(dead) != tc.failed {
				t.Fatalf("dead letters %+v, want %d", dead, tc.failed)
			}
		})
	}
}

// On SIGTERM, a delivery still running at the end of the grace period is cancelled and given
// back, ready at once for another replica, instead of waiting for the end of its lease; it is
// neither failed nor done. One that ends within the grace period is completed.
func TestServiceGivesBackTheDeliveryThatRunsWhenItStops(t *testing.T) {
	for name, tc := range map[string]struct {
		grace    time.Duration
		finishes bool
	}{
		"past the grace period":   {100 * time.Millisecond, false},
		"within the grace period": {5 * time.Second, true},
	} {
		t.Run(name, func(t *testing.T) {
			arrived, finish := make(chan struct{}), make(chan struct{})
			ended := make(chan string, 1) // how the partner's server saw the delivery end
			hook := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				close(arrived)
				select {
				case <-r.Context().Done():
					ended <- "cancelled"
				case <-finish:
					ended <- "answered"
				}
			}))
			defer hook.Close()
			q := &jobs.Memory{}
			ref, stop := running(t, q, tc.grace, Endpoint{Name: "erp", Kind: KindWebhook,
				Webhook: &webhook.Config{URL: hook.URL, AllowHTTP: true, Secret: secret.Ref{Env: "S"}}})
			if _, err := q.Send(t.Context(), DefaultQueue, envelope(t, "77777777-7777-4777-8777-777777777777", map[string]any{
				"endpoint": "erp", "fileName": "po.edi", "archiveSha256": string(ref)}), 0); err != nil {
				t.Fatal(err)
			}
			select {
			case <-arrived:
			case <-time.After(30 * time.Second):
				t.Fatal("the delivery did not start")
			}
			if tc.finishes {
				time.AfterFunc(50*time.Millisecond, func() { close(finish) })
			}
			stop()
			left, err := q.Claim(t.Context(), DefaultQueue, 10, time.Minute)
			if err != nil {
				t.Fatal(err)
			}
			results, _ := q.Stats(t.Context(), ResultQueue)
			if tc.finishes {
				if got := <-ended; got != "answered" || len(left) != 0 || results.Depth != 1 {
					t.Fatalf("%s, %d jobs left, %d results; want the delivery finished and completed", got, len(left), results.Depth)
				}
				return
			}
			select {
			case <-ended:
			case <-time.After(20 * time.Second): // well before the timeout of the webhook itself
				t.Error("the delivery given back still runs: two replicas would send the file at once")
			}
			if len(left) != 1 || left[0].Attempt != 2 || results.Depth != 0 || len(q.Dead(DefaultQueue)) != 0 {
				t.Fatalf("jobs ready %+v, %d results, %d dead letters; want the job ready for another replica, and nothing else",
					left, results.Depth, len(q.Dead(DefaultQueue)))
			}
		})
	}
}

// quiet is a queue whose first statistics never come.
type quiet struct {
	*jobs.Memory
	asked atomic.Int32
}

func (q *quiet) Stats(ctx context.Context, queue string) (jobs.Stats, error) {
	if q.asked.Add(1) == 1 {
		<-ctx.Done()
		return jobs.Stats{}, ctx.Err()
	}
	return q.Memory.Stats(ctx, queue)
}

// The gauges of the queue, which its alerts read, come back after a statement that never
// answered, instead of showing for ever the depth of before.
func TestTheQueueIsWatchedAgainAfterASilentDatabase(t *testing.T) {
	q := &quiet{Memory: &jobs.Memory{}}
	if _, err := q.Send(t.Context(), DefaultQueue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	registry := obs.NewRegistry()
	s, err := New(t.Context(), &Config{ReplicaID: "r1", ArchiveDir: t.TempDir(), Deliver: &DeliverConfig{}},
		func(string) string { return "" }, noLog, Options{Queue: q, Metrics: registry})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { s.watchQueue(ctx, 20*time.Millisecond); close(done) }()
	eventually(t, "the depth of the queue", func() bool {
		answer := httptest.NewRecorder()
		registry.Handler().ServeHTTP(answer, httptest.NewRequest(http.MethodGet, "/metrics", nil))
		return strings.Contains(answer.Body.String(), `libredi_queue_depth{queue="`+DefaultQueue+`"} 1`)
	})
	cancel()
	<-done
}
