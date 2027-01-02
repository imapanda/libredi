package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/jobschema"
)

// withField returns a valid delivery job with one field of its envelope set to value.
func withField(t *testing.T, field string, value any) []byte {
	t.Helper()
	var job map[string]any
	payload := map[string]any{"endpoint": "erp-in", "fileName": "orders.edi", "archiveSha256": strings.Repeat("a", 64)}
	if err := json.Unmarshal(envelope(t, "44444444-4444-4444-8444-444444444444", payload), &job); err != nil {
		t.Fatal(err)
	}
	job[field] = value
	b, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// A job the generated types read without complaint, but that breaks the formats and patterns of
// contracts/jobs, is refused before anything acts on it (#401).
func TestDecodeChecksTheJobAgainstItsSchemas(t *testing.T) {
	for _, c := range []struct {
		name, want string
		message    []byte
	}{
		{"a date that is no date", "/enqueuedAt: format", withField(t, "enqueuedAt", "yesterday")},
		{"a forged trace", "/traceparent: pattern", withField(t, "traceparent", "00-zz")},
		{"a correlation that is no UUID", "/correlationId: format", withField(t, "correlationId", "run-1")},
		{"a file name with a folder", "/payload/fileName: pattern", withField(t, "payload",
			map[string]any{"endpoint": "erp-in", "fileName": "in/orders.edi", "archiveSha256": strings.Repeat("a", 64)})},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, _, err := decode(c.message)
			var invalid *jobschema.Error
			if !errors.Is(err, errInvalidJob) || !errors.As(err, &invalid) || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("decode() error = %v, want an invalid job at %s", err, c.want)
			}
		})
	}
}

// A result tells the worker to move a message: it is sent only on the word of a valid envelope.
// A valid envelope with a payload that breaks its schema still gets its INVALID_JOB result.
func TestNoResultIsSentOnTheWordOfAnInvalidEnvelope(t *testing.T) {
	s := &Service{log: slog.New(slog.DiscardHandler), now: time.Now}
	forged := withField(t, "messageId", "not-a-message")
	if out := s.result(jobs.ClaimedJob{ID: "1", Message: forged}, errInvalidJob); out != nil {
		t.Fatalf("result() = %s, want no result for an envelope that breaks its schema", out[0].Message)
	}
	// A job of another type or version, with a valid envelope and a payload that names a file,
	// is not a delivery: no result moves its message.
	for field, value := range map[string]any{"type": "message.parse", "version": 2} {
		other := withField(t, field, value)
		if _, _, err := decode(other); !errors.Is(err, errInvalidJob) {
			t.Fatalf("decode() with %s %v = %v, want an invalid job", field, value, err)
		}
		if out := s.result(jobs.ClaimedJob{ID: "3", Message: other}, errInvalidJob); out != nil {
			t.Fatalf("result() = %s, want no result for a job of another %s", out[0].Message, field)
		}
	}
	badName := withField(t, "payload", map[string]any{"endpoint": "erp-in", "fileName": "..", "archiveSha256": strings.Repeat("a", 64)})
	_, _, err := decode(badName)
	out := s.result(jobs.ClaimedJob{ID: "2", Message: badName}, err)
	if len(out) != 1 || !strings.Contains(string(out[0].Message), `"code":"INVALID_JOB"`) {
		t.Fatalf("result() = %v, want one failed result with the code INVALID_JOB", out)
	}
}

// Forged jobs go to the dead-letter queue with what is wrong, nothing is written anywhere, and the
// service goes on delivering the valid ones.
func TestForgedJobsAreDeadLetteredAndTheServiceGoesOn(t *testing.T) {
	root := t.TempDir()
	dst := filepath.Join(root, "erp-in")
	if err := os.MkdirAll(dst, 0o750); err != nil {
		t.Fatal(err)
	}
	cfg := &Config{
		ReplicaID:  "test-replica",
		ArchiveDir: filepath.Join(root, "archive"),
		Deliver:    &DeliverConfig{},
		Endpoints:  []Endpoint{{Name: "erp-in", Kind: KindFolder, Environment: "test", Folder: &dropfolder.Config{Dir: dst}}},
	}
	if err := cfg.Endpoints[0].Folder.Validate(); err != nil {
		t.Fatal(err)
	}
	queue := &jobs.Memory{}
	svc, err := New(t.Context(), cfg, func(string) string { return "" }, slog.New(slog.NewTextHandler(io.Discard, nil)), Options{Queue: queue})
	if err != nil {
		t.Fatal(err)
	}
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+DESADV'"))
	if err != nil {
		t.Fatal(err)
	}
	valid := envelope(t, "55555555-5555-4555-8555-555555555555",
		map[string]any{"endpoint": "erp-in", "fileName": "desadv.edi", "archiveSha256": string(ref)})
	for _, message := range [][]byte{
		[]byte("not json at all"),
		withField(t, "enqueuedAt", "yesterday"),
		withField(t, "payload", map[string]any{"endpoint": "erp-in", "fileName": "../escape.edi", "archiveSha256": string(ref)}),
		valid,
	} {
		if _, err := queue.Send(t.Context(), DefaultQueue, message, 0); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	eventually(t, "the jobs to end", func() bool {
		s, _ := queue.Stats(t.Context(), DefaultQueue)
		return s.Depth == 0 && s.InFlight == 0
	})
	cancel()
	<-done

	dead := queue.Dead(DefaultQueue)
	if len(dead) != 3 {
		t.Fatalf("dead letters %+v, want the 3 forged jobs", dead)
	}
	reasons := make([]string, 0, len(dead))
	for _, letter := range dead {
		reasons = append(reasons, letter.Reason)
	}
	all := strings.Join(reasons, "\n")
	for _, want := range []string{
		"invalid transport.deliver job: the job is not JSON",
		"invalid transport.deliver job: the envelope is not valid: /enqueuedAt: format",
		"invalid transport.deliver job: the payload is not valid: /payload/fileName: pattern",
	} {
		if !strings.Contains(all, want) {
			t.Errorf("no dead letter says %q; they say:\n%s", want, all)
		}
	}
	entries, err := os.ReadDir(dst)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "desadv.edi" {
		t.Fatalf("the drop folder holds %v, want the valid delivery only", entries)
	}
	if _, err := os.Stat(filepath.Join(root, "escape.edi")); !os.IsNotExist(err) {
		t.Fatalf("a forged job wrote outside its folder: %v", err)
	}
}

// The worker sends an alert again itself, for as long as its incident lasts: each try that fails
// tells it, and leaves no letter among those of the files that a partner did not get.
func TestAnAlertThatCannotBeDeliveredLeavesAResultAndNoLetter(t *testing.T) {
	root := t.TempDir()
	cfg := &Config{ReplicaID: "test-replica", ArchiveDir: filepath.Join(root, "archive"), Deliver: &DeliverConfig{}}
	queue := &jobs.Memory{}
	svc, err := New(t.Context(), cfg, func(string) string { return "" }, slog.New(slog.DiscardHandler), Options{Queue: queue})
	if err != nil {
		t.Fatal(err)
	}
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("An order waits."))
	if err != nil {
		t.Fatal(err)
	}
	const alert, file = "5e5e5e5e-5e5e-8e5e-9e5e-5e5e5e5e5e5e", "5e5e5e5e-5e5e-7e5e-9e5e-5e5e5e5e5e5e"
	// Two tries of one alert, and a file of a message, each refused for good at once: for its name.
	for _, id := range []string{alert, alert, file} {
		job := envelope(t, id, map[string]any{"endpoint": "erp-in", "fileName": "../waits.txt", "archiveSha256": string(ref)})
		if _, err := queue.Send(t.Context(), DefaultQueue, job, 0); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	eventually(t, "the three results", func() bool {
		s, _ := queue.Stats(t.Context(), ResultQueue)
		return s.Depth == 3
	})
	cancel()
	<-done
	dead := queue.Dead(DefaultQueue)
	if len(dead) != 1 || !strings.Contains(string(dead[0].Message), file) {
		t.Fatalf("dead letters %+v, want that of the file only", dead)
	}
}
