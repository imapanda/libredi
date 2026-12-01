package service

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

func TestTheExampleConfigurationIsValid(t *testing.T) {
	if _, err := Load(filepath.Join("..", "..", "connectors.example.json")); err != nil {
		t.Fatal(err)
	}
}

func TestLoadReportsMistakes(t *testing.T) {
	cases := map[string]string{
		"unknown key":          `{"archiveDir":"/a","endpoints":[],"archive_dir":"/b"}`,
		"no archive":           `{"endpoints":[]}`,
		"poll without intake":  `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"},"poll":{"interval":"10s"}}]}`,
		"deliver without db":   `{"archiveDir":"/a","deliver":{},"endpoints":[]}`,
		"duplicate endpoint":   `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"}},{"name":"f","kind":"folder","folder":{"dir":"/g"}}]}`,
		"interval too short":   `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"},"poll":{"interval":"10ms"}}]}`,
		"kind and section":     `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"sftp","folder":{"dir":"/f"}}]}`,
		"sftp without hostkey": `{"archiveDir":"/a","endpoints":[{"name":"s","kind":"sftp","sftp":{"host":"h","user":"u","password":{"env":"P"}},"push":{"dir":"/in"}}]}`,
		"bad name":             `{"archiveDir":"/a","endpoints":[{"name":"Bad Name","kind":"folder","folder":{"dir":"/f"}}]}`,
		"interval not string":  `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"},"poll":{"interval":30}}]}`,
	}
	for name, body := range cases {
		path := filepath.Join(t.TempDir(), "c.json")
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(path); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// fakeIntake records what the api would receive.
type fakeIntake struct {
	mu    sync.Mutex
	files map[string]string // idempotency key -> body
	names []string
}

func (f *fakeIntake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer intake-token" || r.URL.Query().Get("environment") != "test" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	f.files[r.Header.Get("Idempotency-Key")] = string(body)
	f.names = append(f.names, r.URL.Query().Get("fileName"))
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, `{"id":"0b0a5f5e-5d0c-4f43-9d52-4a3f0d9d7a11"}`)
}

func envelope(t *testing.T, messageID string, payload map[string]any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(map[string]any{"type": DeliverJobType, "version": 1, "messageId": messageID,
		"environment": "test", "enqueuedAt": time.Now().UTC().Format(time.RFC3339), "payload": payload})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestServiceReceivesAndDelivers(t *testing.T) {
	root := t.TempDir()
	src, dst := filepath.Join(root, "erp-out"), filepath.Join(root, "erp-in")
	for _, d := range []string{src, dst} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	api := &fakeIntake{files: map[string]string{}}
	apiSrv := httptest.NewServer(api)
	defer apiSrv.Close()

	var hooks []string
	var hooksMu sync.Mutex
	hookSrv := httptest.NewServer(&webhook.Receiver{Secrets: [][]byte{[]byte("hook-secret")}, Archive: &archive.Memory{},
		Deliver: func(_ context.Context, r webhook.Received) error {
			hooksMu.Lock()
			defer hooksMu.Unlock()
			hooks = append(hooks, r.IdempotencyKey)
			return nil
		}})
	defer hookSrv.Close()

	cfg := &Config{
		ReplicaID:  "test-replica",
		ArchiveDir: filepath.Join(root, "archive"),
		Intake:     &IntakeConfig{URL: apiSrv.URL, Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		Deliver:    &DeliverConfig{},
		Endpoints: []Endpoint{
			{Name: "erp-out", Kind: KindFolder, Folder: &dropfolder.Config{Dir: src}, Poll: &PollConfig{Interval: Duration(50 * time.Millisecond)}},
			{Name: "erp-in", Kind: KindFolder, Folder: &dropfolder.Config{Dir: dst}},
			{Name: "erp-hook", Kind: KindWebhook, Webhook: &webhook.Config{URL: hookSrv.URL, AllowHTTP: true, Secret: secret.Ref{Env: "HOOK_SECRET"}}},
		},
	}
	for i := range cfg.Endpoints {
		if f := cfg.Endpoints[i].Folder; f != nil {
			if err := f.Validate(); err != nil {
				t.Fatal(err)
			}
		}
	}
	getenv := func(k string) string {
		return map[string]string{"INTAKE_TOKEN": "intake-token", "HOOK_SECRET": "hook-secret"}[k]
	}
	queue := &jobs.Memory{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc, err := New(t.Context(), cfg, getenv, log, Options{Queue: queue})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()

	// In: a file the ERP drops reaches the api intake, once stable.
	if err := os.WriteFile(filepath.Join(src, "invoice.csv"), []byte("a;b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the intake", func() bool { api.mu.Lock(); defer api.mu.Unlock(); return len(api.files) == 1 })
	for key, body := range api.files {
		if !strings.HasPrefix(key, "connectors:erp-out:") || body != "a;b\n" || api.names[0] != "invoice.csv" {
			t.Fatalf("intake got %q = %q (%v)", key, body, api.names)
		}
	}

	// Out: transport.deliver jobs to a drop folder (twice: the retry is idempotent) and a webhook.
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	payload := func(endpoint string) map[string]any {
		return map[string]any{"endpoint": endpoint, "fileName": "orders.edi", "archiveSha256": string(ref)}
	}
	for _, j := range []json.RawMessage{
		envelope(t, "11111111-1111-4111-8111-111111111111", payload("erp-in")),
		envelope(t, "11111111-1111-4111-8111-111111111111", payload("erp-in")),
		envelope(t, "22222222-2222-4222-8222-222222222222", payload("erp-hook")),
		envelope(t, "33333333-3333-4333-8333-333333333333", payload("nowhere")),
	} {
		if _, err := queue.Send(t.Context(), DefaultQueue, j, 0); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, "the deliveries", func() bool {
		s, _ := queue.Stats(t.Context(), DefaultQueue)
		return s.Depth == 0 && s.InFlight == 0
	})
	if b, err := os.ReadFile(filepath.Join(dst, "orders.edi")); err != nil || string(b) != "UNH+1+ORDERS'" {
		t.Fatalf("drop folder: %q, %v", b, err)
	}
	hooksMu.Lock()
	if len(hooks) != 1 || hooks[0] != "22222222-2222-4222-8222-222222222222" {
		t.Fatalf("webhooks %v", hooks)
	}
	hooksMu.Unlock()
	dead := queue.Dead(DefaultQueue)
	if len(dead) != 1 || !strings.Contains(dead[0].Reason, `no destination endpoint "nowhere"`) {
		t.Fatalf("dead letters %+v", dead)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after the context ended")
	}
}
