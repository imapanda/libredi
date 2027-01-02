package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/service"
)

// syncWriter is a log several goroutines write.
type syncWriter struct {
	mu sync.Mutex
	b  strings.Builder
}

func (w *syncWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}
func (w *syncWriter) String() string { w.mu.Lock(); defer w.mu.Unlock(); return w.b.String() }

// SIGTERM while a partner holds a delivery (#610): the process gives the job back in PostgreSQL
// once jobsGrace has passed, ready at once for another replica, and exits 0. Left claimed, the
// job would wait for the end of its lease.
func TestSIGTERMGivesARunningDeliveryBack(t *testing.T) {
	url := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL is not set")
	}
	pool, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	const queue = "t_sigterm"
	q := &jobs.Postgres{Pool: pool}
	for _, name := range []string{queue, queue + jobs.DeadLetterSuffix} {
		_, _ = pool.Exec(t.Context(), "select pgmq.drop_queue($1)", name)
	}
	for _, name := range []string{queue, service.ResultQueue} {
		if err := q.Create(t.Context(), name); err != nil {
			t.Fatal(err)
		}
	}

	arrived := make(chan struct{}, 1)
	partner := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		arrived <- struct{}{}
		<-r.Context().Done() // never answers
	}))
	defer partner.Close()
	dir := t.TempDir()
	ref, _, err := (&archive.Filesystem{Root: filepath.Join(dir, "archive")}).Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(dir, "connectors.json")
	if err := os.WriteFile(config, fmt.Appendf(nil, `{"archiveDir":%q,"database":{"env":"DB"},"deliver":{"queue":%q},
		"egress":{"allow":["127.0.0.0/8"]},"certificateCheck":{"off":true},
		"endpoints":[{"name":"erp","environment":"test","kind":"webhook","webhook":{"url":%q,"allowHttp":true,"secret":{"env":"HOOK"}}}]}`,
		filepath.Join(dir, "archive"), queue, partner.URL), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"CONNECTORS_CONFIG": config, "DB": url, "HOOK": "a-secret", "PORT": strconv.Itoa(freePort(t))}
	log := &syncWriter{}
	exit := make(chan int, 1)
	go func() { exit <- run(nil, func(k string) string { return env[k] }, log) }()

	job, err := json.Marshal(map[string]any{"type": service.DeliverJobType, "version": service.DeliverJobVersion,
		"messageId": "88888888-8888-4888-8888-888888888888", "environment": "test", "enqueuedAt": time.Now().UTC().Format(time.RFC3339),
		"payload": map[string]any{"endpoint": "erp", "fileName": "po.edi", "archiveSha256": string(ref)}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := q.Send(t.Context(), queue, job, 0); err != nil {
		t.Fatal(err)
	}
	// The signal only once the delivery runs: the process listens for it by then.
	select {
	case <-arrived:
	case code := <-exit:
		t.Fatalf("exited %d before the delivery: %s", code, log)
	case <-time.After(20 * time.Second):
		t.Fatalf("the delivery did not start: %s", log)
	}
	stopped := time.Now()
	if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-exit:
		// Past the stop_grace_period of compose.yaml, Docker kills the process.
		if took := time.Since(stopped); code != 0 || took > 20*time.Second {
			t.Errorf("exit code %d after %v, want 0 within 20 s: %s", code, took, log)
		}
	case <-time.After(30 * time.Second):
		t.Fatalf("still running long after SIGTERM: %s", log)
	}
	left, err := q.Claim(t.Context(), queue, 10, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if len(left) != 1 || left[0].Attempt != 2 {
		t.Fatalf("jobs ready %+v, want the delivery, ready for its second attempt: %s", left, log)
	}
}
