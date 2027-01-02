package service

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	genjobs "github.com/imapanda/libredi/services/connectors/internal/generated/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

func TestTheExampleConfigurationIsValid(t *testing.T) {
	if _, err := Load(filepath.Join("..", "..", "connectors.example.json")); err != nil {
		t.Fatal(err)
	}
}

// scripts/init-env.sh copies connectors.compose.json into the configuration folder of a new
// Compose installation: the connectors must start with it, before any endpoint is added.
func TestTheComposeConfigurationIsValidAndDeliversWithoutEndpoints(t *testing.T) {
	cfg, err := Load(filepath.Join("..", "..", "connectors.compose.json"))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Database.IsZero() || cfg.Deliver == nil {
		t.Error("the Compose configuration must take transport.deliver jobs from the database")
	}
	if cfg.ArchiveDir != "/var/lib/libredi/archive" {
		t.Errorf("archiveDir = %q, not the folder compose.yaml mounts", cfg.ArchiveDir)
	}
	if len(cfg.Endpoints) != 0 || cfg.Intake != nil {
		t.Error("the Compose configuration has no endpoint, so it needs no intake token")
	}
}

func TestLoadReportsMistakes(t *testing.T) {
	cases := map[string]string{
		"unknown key":                                `{"archiveDir":"/a","endpoints":[],"archive_dir":"/b"}`,
		"no archive":                                 `{"endpoints":[]}`,
		"poll without intake":                        `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"},"poll":{"interval":"10s"}}]}`,
		"deliver without db":                         `{"archiveDir":"/a","deliver":{},"endpoints":[]}`,
		"deliver too wide":                           `{"archiveDir":"/a","database":{"env":"DB"},"deliver":{"concurrency":17},"endpoints":[]}`,
		"duplicate endpoint":                         `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"}},{"name":"f","kind":"folder","folder":{"dir":"/g"}}]}`,
		"interval too short":                         `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"},"poll":{"interval":"10ms"}}]}`,
		"kind and section":                           `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"sftp","folder":{"dir":"/f"}}]}`,
		"sftp without hostkey":                       `{"archiveDir":"/a","endpoints":[{"name":"s","kind":"sftp","sftp":{"host":"h","user":"u","password":{"env":"P"}},"push":{"dir":"/in"}}]}`,
		"bad name":                                   `{"archiveDir":"/a","endpoints":[{"name":"Bad Name","kind":"folder","folder":{"dir":"/f"}}]}`,
		"maxFileBytes too large":                     `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","maxFileBytes":2147483648,"folder":{"dir":"/f"}}]}`,
		"maxFileBytes negative":                      `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","maxFileBytes":-1,"folder":{"dir":"/f"}}]}`,
		"interval not string":                        `{"archiveDir":"/a","endpoints":[{"name":"f","kind":"folder","folder":{"dir":"/f"},"poll":{"interval":30}}]}`,
		"gateway without intake":                     `{"archiveDir":"/a","endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"}}}`,
		"gateway without user":                       `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"password":{"env":"P"}}}`,
		"gateway without secret":                     `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo"}}`,
		"sweep without url":                          `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"sweep":{"apiKey":{"env":"K"}}}}`,
		"sweep without key":                          `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"sweep":{"url":"http://sftp-gateway:8080"}}}`,
		"sweep too early":                            `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"sweep":{"url":"http://sftp-gateway:8080","apiKey":{"env":"K"},"after":"1s"}}}`,
		"gateway endpoint name":                      `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"endpoints":{"acme":"Acme SFTP"}}}`,
		"sweep user with a dot":                      `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"partners":{"acme.fr":"1"},"sweep":{"url":"http://sftp-gateway:8080","apiKey":{"env":"K"}}}}`,
		"sweep user that is a path, with an account": `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"partners":{"../globex":"1"},"sweep":{"url":"http://sftp-gateway:8080","apiKey":{"env":"K"},"account":"libredi-sweeper"}}}`,
		"sweep user named .., with an account":       `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"partners":{"..":"1"},"sweep":{"url":"http://sftp-gateway:8080","apiKey":{"env":"K"},"account":"libredi-sweeper"}}}`,
		"sweep of the account itself":                `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"partners":{"libredi-sweeper":"1"},"sweep":{"url":"http://sftp-gateway:8080","apiKey":{"env":"K"},"account":"libredi-sweeper"}}}`,
		"sweep account that is a path":               `{"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"partners":{"acme":"1"},"sweep":{"url":"http://sftp-gateway:8080","apiKey":{"env":"K"},"account":"a/b"}}}`,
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

// fakeIntake follows POST /messages/archived: it checks the archive holds the object with
// that size, as the api does, and records the request.
type fakeIntake struct {
	mu       sync.Mutex
	archive  archive.Archive
	received []api.ArchivedFile
}

func (f *fakeIntake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var a api.ArchivedFile
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if r.URL.Path != "/messages/archived" || r.Header.Get("Authorization") != "Bearer intake-token" || dec.Decode(&a) != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	obj, err := f.archive.Get(r.Context(), archive.Ref(a.ArchiveSha256))
	if err != nil {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return
	}
	n, _ := io.Copy(io.Discard, obj)
	_ = obj.Close()
	if n != int64(a.Size) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.received = append(f.received, a)
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, `{"id":"0b0a5f5e-5d0c-4f43-9d52-4a3f0d9d7a11"}`)
}

func envelope(t *testing.T, messageID string, payload map[string]any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(map[string]any{"type": DeliverJobType, "version": 1, "messageId": messageID,
		"environment": "test", "enqueuedAt": time.Now().UTC().Format(time.RFC3339), "payload": payload,
		"traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa1c3d02e7-01"})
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
	api := &fakeIntake{archive: &archive.Filesystem{Root: filepath.Join(root, "archive")}}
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
	eventually(t, "the intake", func() bool { api.mu.Lock(); defer api.mu.Unlock(); return len(api.received) == 1 })
	got := api.received[0]
	if !strings.HasPrefix(got.IdempotencyKey, "connectors:erp-out:") || got.Size != 4 || got.Environment != "test" ||
		*got.EndpointId != "erp-out" || *got.RemoteName != filepath.Join(src, "invoice.csv") || got.ReceivedAt.IsZero() {
		t.Fatalf("intake got %+v", got)
	}

	// Out: transport.deliver jobs to a drop folder (twice: the retry is idempotent) and a webhook.
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	payload := func(endpoint string) map[string]any {
		return map[string]any{"endpoint": endpoint, "fileName": "orders.edi", "archiveSha256": string(ref)}
	}
	ids := map[string]string{} // queue id of each delivery job -> what it is
	for name, j := range map[string]json.RawMessage{
		"folder":       envelope(t, "11111111-1111-4111-8111-111111111111", payload("erp-in")),
		"folder again": envelope(t, "11111111-1111-4111-8111-111111111111", payload("erp-in")),
		"webhook":      envelope(t, "22222222-2222-4222-8222-222222222222", payload("erp-hook")),
		"nowhere":      envelope(t, "33333333-3333-4333-8333-333333333333", payload("nowhere")),
	} {
		id, err := queue.Send(t.Context(), DefaultQueue, j, 0)
		if err != nil {
			t.Fatal(err)
		}
		ids[id] = name
	}
	eventually(t, "the deliveries", func() bool {
		s, _ := queue.Stats(t.Context(), DefaultQueue)
		return s.Depth == 0 && s.InFlight == 0
	})
	if b, err := os.ReadFile(filepath.Join(dst, "orders.edi")); err != nil || string(b) != "UNH+1+ORDERS'" {
		t.Fatalf("drop folder: %q, %v", b, err)
	}
	hooksMu.Lock()
	// The key of the delivery, not the message id (#424).
	wantKey := deliveryKey(Delivery{MessageID: "22222222-2222-4222-8222-222222222222", Endpoint: "erp-hook",
		FileName: "orders.edi", Ref: string(ref)})
	if len(hooks) != 1 || hooks[0] != wantKey {
		t.Fatalf("webhooks %v, want the key %s", hooks, wantKey)
	}
	hooksMu.Unlock()
	dead := queue.Dead(DefaultQueue)
	if len(dead) != 1 || !strings.Contains(dead[0].Reason, `no destination endpoint has this name: "nowhere"`) {
		t.Fatalf("dead letters %+v", dead)
	}

	// Every delivery that ended has its transport.result for the worker, sent with the end
	// of the job, valid against contracts/jobs/transport-result.schema.json; a failure
	// carries a code and a generic text only.
	results, err := queue.Claim(t.Context(), ResultQueue, 10, time.Minute)
	if err != nil || len(results) != 4 {
		t.Fatalf("results %d, %v", len(results), err)
	}
	validate := resultSchema(t)
	outcomes := map[string]string{}
	for _, r := range results {
		var env genjobs.JobEnvelope
		if err := json.Unmarshal(r.Message, &env); err != nil || env.Type != ResultJobType || env.Version != 1 {
			t.Fatalf("result envelope %s: %v", r.Message, err)
		}
		var payload any
		raw, _ := json.Marshal(env.Payload)
		_ = json.Unmarshal(raw, &payload)
		if err := validate.Validate(payload); err != nil {
			t.Fatalf("result %s does not match the schema: %v", raw, err)
		}
		if env.Traceparent == nil || !strings.HasPrefix(*env.Traceparent, "00-4bf92f3577b34da6a3ce929d0e0e4736-") ||
			strings.Contains(*env.Traceparent, "00f067aa1c3d02e7") {
			t.Fatalf("the result does not continue the delivery's trace as a span of its own: %v", env.Traceparent)
		}
		name := ids[env.Payload["deliveryId"].(string)]
		outcomes[name] = env.Payload["outcome"].(string)
		if env.Payload["archiveSha256"] != string(ref) {
			t.Fatalf("result names file %v", env.Payload["archiveSha256"])
		}
		if name == "nowhere" {
			e := env.Payload["error"].(map[string]any)
			if e["code"] != "UNKNOWN_ENDPOINT" || strings.Contains(e["message"].(string), "nowhere") || env.MessageID == nil || *env.MessageID != "33333333-3333-4333-8333-333333333333" {
				t.Fatalf("failure result %v", e)
			}
		}
	}
	if outcomes["folder"] != "delivered" || outcomes["folder again"] != "delivered" || outcomes["webhook"] != "delivered" || outcomes["nowhere"] != "failed" {
		t.Fatalf("outcomes %v", outcomes)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after the context ended")
	}
}

// resultSchema compiles the transport.result payload schema of contracts/jobs.
func resultSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	c := jsonschema.NewCompiler()
	c.AssertFormat()
	path, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "contracts", "jobs", "transport-result.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := c.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

// SFTPGo's upload action reaches the hook through the service's handler: wrong credentials
// are refused, an upload is archived and handed to the intake with the partner of its user,
// and every other path still goes to the base handler.
func TestServiceServesTheSFTPGoHook(t *testing.T) {
	dir := t.TempDir()
	fake := &fakeIntake{archive: &archive.Filesystem{Root: dir}}
	apiSrv := httptest.NewServer(fake)
	defer apiSrv.Close()
	cfg := &Config{
		ArchiveDir:  dir,
		Intake:      &IntakeConfig{URL: apiSrv.URL, Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		Endpoints:   []Endpoint{},
		SFTPGateway: &SFTPGatewayConfig{Username: "sftpgo", Password: secret.Ref{Env: "HOOK_PASSWORD"}, Partners: map[string]string{"retail": "7"}},
	}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"INTAKE_TOKEN": "intake-token", "HOOK_PASSWORD": "hook-secret"}
	svc, err := New(context.Background(), cfg, func(k string) string { return env[k] }, slog.New(slog.DiscardHandler), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	base := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	srv := httptest.NewServer(svc.Handler(base))
	defer srv.Close()

	upload := func(password string) *http.Response {
		t.Helper()
		var body strings.Builder
		form := multipart.NewWriter(&body)
		_ = form.WriteField("user", "retail")
		_ = form.WriteField("path", "/in/orders.edi")
		part, _ := form.CreateFormFile("file", "orders.edi")
		_, _ = io.WriteString(part, "UNA:+.? 'UNB+UNOC:3'")
		_ = form.Close()
		req, _ := http.NewRequest(http.MethodPost, srv.URL+HookPath, strings.NewReader(body.String()))
		req.Header.Set("Content-Type", form.FormDataContentType())
		req.SetBasicAuth("sftpgo", password)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp
	}
	if got := upload("wrong").StatusCode; got != http.StatusUnauthorized {
		t.Fatalf("wrong password: %d", got)
	}
	if got := upload("hook-secret").StatusCode; got != http.StatusOK {
		t.Fatalf("upload: %d", got)
	}
	fake.mu.Lock()
	received := fake.received
	fake.mu.Unlock()
	if len(received) != 1 || received[0].PartnerId == nil || *received[0].PartnerId != "7" ||
		received[0].EndpointId == nil || *received[0].EndpointId != "sftp-gateway" {
		t.Fatalf("intake got %+v", received)
	}
	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusTeapot {
		t.Fatalf("other paths: %d", resp.StatusCode)
	}
}

func TestADeliveryWithoutMessageIsRefused(t *testing.T) {
	// The contract lets a job about no message leave messageId out; transport.deliver is about one.
	payload := map[string]any{"endpoint": "erp", "fileName": "orders.csv", "archiveSha256": strings.Repeat("a", 64)}
	var document map[string]any
	_ = json.Unmarshal(envelope(t, "33333333-3333-4333-8333-333333333333", payload), &document)
	delete(document, "messageId")
	message, _ := json.Marshal(document)
	if _, _, err := decode(message); !errors.Is(err, errInvalidJob) || !strings.Contains(err.Error(), "needs a messageId") {
		t.Fatalf("decode() error = %v, want an invalid job that needs a messageId", err)
	}
	if out := (&Service{log: slog.New(slog.DiscardHandler), now: time.Now}).result(jobs.ClaimedJob{Message: message}, nil); out != nil {
		t.Fatalf("result() = %v, want no result for a job about no message", out)
	}
	if _, d, err := decode(envelope(t, "33333333-3333-4333-8333-333333333333", payload)); err != nil || d.MessageID != "33333333-3333-4333-8333-333333333333" {
		t.Fatalf("decode() = %+v, %v", d, err)
	}
}

func TestSMTPEndpointSendsTheFileAsBodyOrAttachment(t *testing.T) {
	a := &archive.Memory{}
	s := &Service{archive: a}
	text := "The certificate expires in 7 days.\n"
	alert, _, _ := a.Put(t.Context(), strings.NewReader(text))
	binary, _, _ := a.Put(t.Context(), strings.NewReader("PK\x03\x04\x00"))
	d := Delivery{FileName: "[Libredi] Certificate expiring.txt", ContentType: "text/plain", Ref: string(alert), MessageID: "m1"}

	m, err := s.mail(t.Context(), SMTPEndpoint{To: []string{"ops@libredi.test"}}, d)
	if err != nil || len(m.Attachments) != 1 || m.Subject != d.FileName || m.MessageID != deliveryKey(d)+"@connectors.libredi" {
		t.Fatalf("attachment by default: %+v, %v", m, err)
	}
	inline := SMTPEndpoint{To: []string{"ops@libredi.test"}, Body: BodyInlineText}
	m, err = s.mail(t.Context(), inline, d)
	if err != nil || len(m.Attachments) != 0 || m.Text != text || m.Subject != "[Libredi] Certificate expiring" {
		t.Fatalf("inline text: %+v, %v", m, err)
	}
	inline.Subject = "Libredi alert"
	if m, _ = s.mail(t.Context(), inline, d); m.Subject != "Libredi alert" {
		t.Fatalf("the endpoint's subject is not used: %q", m.Subject)
	}

	d.Ref = string(binary)
	_, err = s.mail(t.Context(), inline, d)
	if !retry.IsPermanent(err) || classify(err).Code != "NOT_TEXT" {
		t.Fatalf("a binary file: %v", err)
	}
	d.Ref = strings.Repeat("0", 64)
	if _, err = s.mail(t.Context(), inline, d); !retry.IsPermanent(err) || classify(err).Code != "FILE_UNAVAILABLE" {
		t.Fatalf("a missing file: %v", err)
	}

	bad := Endpoint{Name: "alerts", Kind: KindSMTP, SMTP: &SMTPEndpoint{To: []string{"ops@libredi.test"}, Body: "html"}}
	if err := bad.validate(); err == nil || !strings.Contains(err.Error(), "inline-text") {
		t.Fatalf("validate = %v, want the body values named", err)
	}
}

func TestEgressAllowListIsCheckedAndForbiddenDestinationsHaveTheirCode(t *testing.T) {
	cfg := Config{ArchiveDir: t.TempDir(), Egress: &EgressConfig{Allow: []string{"10.20.0.0/16", "erp.internal", "10.0.0.0/99"}}}
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "10.0.0.0/99") {
		t.Fatalf("Validate() = %v, want the invalid CIDR named", err)
	}
	cfg.Egress.Allow = cfg.Egress.Allow[:2]
	p, err := cfg.EgressPolicy()
	if err != nil || len(p.Allow) != 1 || len(p.AllowHosts) != 1 {
		t.Fatalf("policy %+v, %v", p, err)
	}
	wrapped := fmt.Errorf("sftp push: %w", retry.Permanent(egress.ErrForbidden))
	if r := classify(wrapped); r.Code != "DESTINATION_FORBIDDEN" || strings.Contains(r.Message, "sftp") {
		t.Fatalf("classify = %+v", r)
	}
}

// The worker is told whose failure it was: an archive that does not answer is not a partner that
// cannot be reached.
func TestAnArchiveThatDoesNotAnswerHasItsCode(t *testing.T) {
	for err, want := range map[error]string{
		archive.ErrUnavailable: "ARCHIVE_UNAVAILABLE",
		archive.ErrCorrupted:   "FILE_UNAVAILABLE",
		archive.ErrNotFound:    "FILE_UNAVAILABLE",
	} {
		if got := classify(fmt.Errorf("push /in/orders.edi: %w", err)).Code; got != want {
			t.Errorf("classify(%v) = %s, want %s", err, got, want)
		}
	}
}

// Every kind of delivery reads the archive the same way: what reading again would not change is
// permanent, an archive that does not answer is not.
func TestDeliveriesTellAFileTheyCannotHaveFromAnArchiveThatFails(t *testing.T) {
	folder := &archive.Filesystem{Root: t.TempDir()}
	ref, _, err := folder.Put(t.Context(), strings.NewReader("UNB+UNOA:3+SENDER+RECIPIENT'"))
	if err != nil {
		t.Fatal(err)
	}
	d := deliveries{folder}
	if _, err := d.Get(t.Context(), archive.Ref(strings.Repeat("0", 64))); !retry.IsPermanent(err) || classify(err).Code != "FILE_UNAVAILABLE" {
		t.Fatalf("a missing file: %v", err)
	}
	stored := filepath.Join(folder.Root, "objects", string(ref[:2]), string(ref[2:4]), string(ref))
	if err := os.Remove(stored); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stored, []byte("UNB+UNOA:3+SEN"), 0o440); err != nil {
		t.Fatal(err)
	}
	r, err := d.Get(t.Context(), ref)
	if err != nil {
		t.Fatal(err)
	}
	_, err = io.ReadAll(r)
	_ = r.Close()
	if !retry.IsPermanent(err) || classify(err).Code != "FILE_UNAVAILABLE" {
		t.Fatalf("a damaged file: %v", err)
	}
	if err := os.Rename(folder.Root, folder.Root+".gone"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Get(t.Context(), ref); err == nil || retry.IsPermanent(err) || classify(err).Code != "ARCHIVE_UNAVAILABLE" {
		t.Fatalf("an archive that is not there: %v", err)
	}
}

func TestConnectionTestFoldersMustBeAbsolute(t *testing.T) {
	cfg := Config{ArchiveDir: t.TempDir(), ConnectionTest: &ConnectionTestConfig{AllowedDirs: []string{"/run/secrets", "relative/dir"}}}
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "relative/dir") {
		t.Fatalf("Validate() = %v, want the relative folder named", err)
	}
	cfg.ConnectionTest.AllowedDirs = cfg.ConnectionTest.AllowedDirs[:1]
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestEndpointEnvsAreTheVariablesOfTheEndpoints(t *testing.T) {
	cfg, err := Load(filepath.Join("..", "..", "connectors.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	envs := cfg.EndpointEnvs()
	if len(envs) == 0 {
		t.Fatal("no variable found in the example's endpoints")
	}
	for _, e := range envs {
		if e == "LIBREDI_DATABASE_URL" || strings.HasPrefix(e, "LIBREDI_CONNECTORS_API_TOKEN") {
			t.Errorf("%s is not an endpoint's secret", e)
		}
	}
	if !slices.Contains(envs, "LIBREDI_ERP_WEBHOOK_SECRET") {
		t.Errorf("the webhook's secret is missing: %v", envs)
	}
}

const storedSFTP = `{"name":"acme","id":"12","kind":"sftp","environment":"test","push":{"dir":"/in"},
	"sftp":{"host":"h.example","user":"u","password":{"stored":"password"},"hostKeyFingerprint":"SHA256:x"}}`

func loadConfig(t *testing.T, body string) (*Config, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "c.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return Load(path)
}

func TestStoredSecretsInTheConfiguration(t *testing.T) {
	db := `"database":{"env":"DB"},`
	ok, err := loadConfig(t, `{`+db+`"archiveDir":"/a","endpoints":[`+storedSFTP+`]}`)
	if err != nil || !ok.HasStoredSecrets() || ok.Endpoints[0].ID != "12" {
		t.Fatalf("a valid configuration: %v", err)
	}
	if got := ok.EndpointEnvs(); len(got) != 0 {
		t.Errorf("EndpointEnvs = %v: a stored secret names no variable", got)
	}
	for name, body := range map[string]string{
		"no id":           `{` + db + `"archiveDir":"/a","endpoints":[` + strings.Replace(storedSFTP, `"id":"12",`, "", 1) + `]}`,
		"no database":     `{"archiveDir":"/a","endpoints":[` + storedSFTP + `]}`,
		"id with a zero":  `{` + db + `"archiveDir":"/a","endpoints":[` + strings.Replace(storedSFTP, `"12"`, `"012"`, 1) + `]}`,
		"id not digits":   `{` + db + `"archiveDir":"/a","endpoints":[` + strings.Replace(storedSFTP, `"12"`, `"a1"`, 1) + `]}`,
		"same id twice":   `{` + db + `"archiveDir":"/a","endpoints":[` + storedSFTP + `,` + strings.Replace(storedSFTP, `"acme"`, `"other"`, 1) + `]}`,
		"bad field":       `{` + db + `"archiveDir":"/a","endpoints":[` + strings.Replace(storedSFTP, `"password"}`, `"Pass word"}`, 1) + `]}`,
		"two sources":     `{` + db + `"archiveDir":"/a","endpoints":[` + strings.Replace(storedSFTP, `{"stored":"password"}`, `{"stored":"password","env":"P"}`, 1) + `]}`,
		"stored database": `{"database":{"stored":"url"},"archiveDir":"/a","endpoints":[]}`,
		"stored token":    `{` + db + `"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"stored":"token"}},"endpoints":[]}`,
		"stored gateway":  `{` + db + `"archiveDir":"/a","intake":{"url":"http://api","environment":"test","token":{"env":"T"}},"endpoints":[],"sftpGateway":{"username":"u","password":{"stored":"password"}}}`,
	} {
		if _, err := loadConfig(t, body); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// Every problem is reported at once.
	_, err = loadConfig(t, `{"archiveDir":"/a","endpoints":[`+strings.Replace(storedSFTP, `"id":"12",`, "", 1)+`]}`)
	if err == nil || !strings.Contains(err.Error(), "need the endpoint's id") || !strings.Contains(err.Error(), "need database") {
		t.Errorf("%v", err)
	}
}

type fakeOpener struct {
	values map[string]string
	calls  []string
}

func (f *fakeOpener) Open(_ context.Context, endpointID, field string) ([]byte, error) {
	f.calls = append(f.calls, endpointID+"/"+field)
	v, ok := f.values[endpointID+"/"+field]
	if !ok {
		return nil, &codedError{"NOT_STORED", "no secret is stored for field " + field}
	}
	return []byte(v), nil
}

type codedError struct{ code, msg string }

func (e *codedError) Error() string     { return e.msg }
func (e *codedError) ErrorCode() string { return e.code }

func TestServiceOpensTheStoredSecretsAtStartUp(t *testing.T) {
	cfg, err := loadConfig(t, `{"database":{"env":"DB"},"archiveDir":"`+t.TempDir()+`","endpoints":[`+storedSFTP+`]}`)
	if err != nil {
		t.Fatal(err)
	}
	env := func(k string) string { return map[string]string{"DB": "postgres://u@127.0.0.1:1/x"}[k] }
	log := slog.New(slog.DiscardHandler)

	opener := &fakeOpener{values: map[string]string{"12/password": "stored-pw"}}
	svc, err := New(t.Context(), cfg, env, log, Options{Secrets: opener})
	if err != nil {
		t.Fatal(err)
	}
	svc.Close()
	if !slices.Equal(opener.calls, []string{"12/password"}) {
		t.Errorf("calls = %v", opener.calls)
	}

	for name, o := range map[string]Options{
		"a field not stored": {Secrets: &fakeOpener{}},
		"no store":           {},
	} {
		svc, err := New(t.Context(), cfg, env, log, o)
		if err == nil {
			svc.Close()
			t.Fatalf("%s: started", name)
		}
		if !strings.Contains(err.Error(), `endpoint "acme"`) {
			t.Errorf("%s: %v", name, err)
		}
	}
	_, err = New(t.Context(), cfg, env, log, Options{Secrets: &fakeOpener{}})
	if !strings.Contains(err.Error(), `"password"`) || !strings.Contains(err.Error(), "NOT_STORED") {
		t.Errorf("the error names neither the field nor the code: %v", err)
	}
}

func TestNewSecretStore(t *testing.T) {
	key := "k1:" + "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
	stored, _ := loadConfig(t, `{"database":{"env":"DB"},"archiveDir":"/a","endpoints":[`+storedSFTP+`]}`)
	plain, _ := loadConfig(t, `{"database":{"env":"DB"},"archiveDir":"/a","endpoints":[]}`)
	noDB, _ := loadConfig(t, `{"archiveDir":"/a","endpoints":[]}`)
	env := func(keys string, public ...string) func(string) string {
		return func(k string) string {
			values := map[string]string{"DB": "postgres://u@127.0.0.1:1/x", "LIBREDI_SEAL_PRIVATE_KEYS": keys}
			if len(public) > 0 {
				values["LIBREDI_SEAL_PUBLIC_KEY"] = public[0]
			}
			return values[k]
		}
	}
	// No keyring, nothing stored: no store, and no error.
	if s, closer, err := NewSecretStore(t.Context(), plain, env("")); s != nil || err != nil {
		t.Errorf("plain: %v, %v", s, err)
	} else {
		closer()
	}
	if s, _, err := NewSecretStore(t.Context(), noDB, env(key)); s != nil || err != nil {
		t.Errorf("no database: %v, %v", s, err)
	}
	// Stored secrets without a keyring, or with a bad one: refused, without the value.
	for _, keys := range []string{"", "k1:short"} {
		_, _, err := NewSecretStore(t.Context(), stored, env(keys))
		if err == nil || strings.Contains(err.Error(), "short") && !strings.Contains(err.Error(), "k1 is not 32 bytes") {
			t.Errorf("%q: %v", keys, err)
		}
	}
	if _, _, err := NewSecretStore(t.Context(), plain, env("k1:short")); err == nil {
		t.Error("a bad keyring was ignored")
	}
	s, closer, err := NewSecretStore(t.Context(), stored, env(key))
	if err != nil || s == nil || s.Keyring.Current() != "k1" {
		t.Fatalf("store: %v, %v", s, err)
	}
	closer()
	// The environment of each endpoint id, as the configuration gives it (#578).
	if s.Environments["12"] != "test" {
		t.Errorf("environments: %v", s.Environments)
	}
	// With the api's public key: it must be the current key's, checked at start-up.
	ring, _ := secret.ParseKeyring(key)
	if s, closer, err := NewSecretStore(t.Context(), stored, env(key, ring.PublicKey())); err != nil || s == nil {
		t.Errorf("the matching public key: %v", err)
	} else {
		closer()
	}
	other := "k1:" + strings.Split(func() string {
		r, _ := secret.ParseKeyring("k1:ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=")
		return r.PublicKey()
	}(), ":")[1]
	if _, _, err := NewSecretStore(t.Context(), stored, env(key, other)); err == nil || !strings.Contains(err.Error(), "seal-public-key") {
		t.Errorf("another public key: %v", err)
	}
}

// The configuration of the E2E (e2e/connectors.json), with the sweeper of #421, is valid, and
// its SFTPGo users each go through an endpoint of their own (#546).
func TestTheE2EConfigurationIsValid(t *testing.T) {
	cfg, err := Load(filepath.Join("..", "..", "..", "..", "e2e", "connectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	if g := cfg.SFTPGateway; g == nil || g.Sweep == nil || !slices.Equal(sweepUsers(g), []string{"erp", "globex", "retail", "zenith"}) {
		t.Fatalf("sftpGateway %+v: want a sweep of the users erp, globex and retail, and of zenith, which the gateway does not have (#646)", cfg.SFTPGateway)
	}
	if e := cfg.SFTPGateway.Endpoints; e["retail"] == e["globex"] || e["globex"] == e["erp"] || e["retail"] == e["erp"] {
		t.Fatalf("endpoints %v: two users share one", e)
	}
}

// A file for a partner whose endpoint is its account on the SFTP gateway goes to its out folder there,
// in the environment of the account, and nowhere else; an endpoint of the configuration with the same
// name keeps what is its own.
func TestDeliveriesToTheGatewaysOutFolders(t *testing.T) {
	var mu sync.Mutex
	files := map[string]string{}
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		p := r.URL.Query().Get("path")
		switch r.Method + " " + strings.TrimPrefix(r.URL.Path, "/api/v2/user/") {
		case "GET files":
			body, ok := files[p]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(body)))
			_, _ = io.WriteString(w, body)
		case "POST files/upload":
			body, _ := io.ReadAll(r.Body)
			files[p] = string(body)
		case "POST file-actions/move":
			files[r.URL.Query().Get("target")] = files[p]
			delete(files, p)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
		}
	}))
	defer gateway.Close()
	erp := t.TempDir()
	cfg := &Config{
		ArchiveDir:       t.TempDir(),
		Intake:           &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		CertificateCheck: &CertCheckConfig{Off: true},
		Endpoints:        []Endpoint{{Name: "erp-sftp", Kind: KindFolder, Folder: &dropfolder.Config{Dir: erp}}},
		SFTPGateway: &SFTPGatewayConfig{Username: "sftpgo", Password: secret.Ref{Env: "HOOK_PASSWORD"},
			Endpoints: map[string]string{"retail": "retail-sftp", "globex": "globex-sftp", "erp": "erp-sftp",
				"twin-a": "twins", "twin-b": "twins"},
			Environments: map[string]string{"globex": "production"},
			Sweep:        &SweepConfig{URL: gateway.URL, APIKey: secret.Ref{Env: "API_KEY"}, Account: "libredi-sweeper", Interval: Duration(time.Hour)}},
	}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"INTAKE_TOKEN": "intake-token", "HOOK_PASSWORD": "hook-password", "API_KEY": "id.key"}
	var logs strings.Builder
	svc, err := New(t.Context(), cfg, func(k string) string { return env[k] }, slog.New(slog.NewJSONHandler(&logs, nil)), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNB+DESPATCH'"))
	if err != nil {
		t.Fatal(err)
	}
	deliver := func(environment, endpoint string) error {
		send := svc.senders[senderKey(environment, endpoint)]
		if send == nil {
			return errUnknownEndpoint
		}
		return send(t.Context(), Delivery{Endpoint: endpoint, FileName: "despatch.edi", Ref: string(ref)})
	}
	if err := errors.Join(deliver("test", "retail-sftp"), deliver("production", "globex-sftp"), deliver("test", "erp-sftp")); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"/retail/out/despatch.edi": "UNB+DESPATCH'", "/globex/out/despatch.edi": "UNB+DESPATCH'"}
	mu.Lock()
	if !maps.Equal(files, want) {
		t.Errorf("on the gateway: %v", files)
	}
	mu.Unlock()
	if _, err := os.Stat(filepath.Join(erp, "despatch.edi")); err != nil {
		t.Errorf("the endpoint of the configuration: %v", err)
	}
	for _, c := range [][2]string{{"production", "retail-sftp"}, {"test", "globex-sftp"}, {"test", "twins"}} {
		if err := deliver(c[0], c[1]); !errors.Is(err, errUnknownEndpoint) {
			t.Errorf("%s in %s: %v, want no destination", c[1], c[0], err)
		}
	}
	// Production's other deliveries stay with the deployment that has its endpoints (#437).
	if !maps.Equal(svc.serves, map[string]bool{"test": true}) {
		t.Errorf("serves %v, want the environment of its own endpoints only", svc.serves)
	}
	if !strings.Contains(logs.String(), `"users":"twin-a, twin-b"`) {
		t.Errorf("nothing says that two users share an endpoint: %s", logs.String())
	}
}

// syncBuffer is a log read while it is written.
type syncBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// The gateway is ours: while it is full, or has no folder for a user yet, the deliveries wait for it, their
// attempts not counted, and none fails. Through the consumer, as they come.
func TestDeliveriesWaitForTheGateway(t *testing.T) {
	var mu sync.Mutex
	files, refused, ready := map[string]bool{}, 0, false
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		p := r.URL.Query().Get("path")
		_, _ = io.Copy(io.Discard, r.Body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/upload") && !ready:
			refused++
			w.WriteHeader(http.StatusNotFound) // no folder
		case strings.HasSuffix(r.URL.Path, "/upload"):
			files[p] = true
		case strings.HasSuffix(r.URL.Path, "/move"):
			delete(files, p)
			files[r.URL.Query().Get("target")] = true
		case files[p]:
			w.Header().Set("Content-Range", "bytes 0-0/4")
			_, _ = io.WriteString(w, "UNB'")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gateway.Close()
	cfg := &Config{
		ArchiveDir:       t.TempDir(),
		Intake:           &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "T"}, Environment: "test"},
		CertificateCheck: &CertCheckConfig{Off: true},
		Deliver:          &DeliverConfig{Concurrency: 4, PerEndpoint: 4},
		SFTPGateway: &SFTPGatewayConfig{Username: "sftpgo", Password: secret.Ref{Env: "T"}, Endpoints: map[string]string{"retail": "retail-sftp"},
			Sweep: &SweepConfig{URL: gateway.URL, APIKey: secret.Ref{Env: "T"}, Account: "libredi-sweeper", Interval: Duration(time.Hour)}},
	}
	queue := &jobs.Memory{}
	var logs syncBuffer
	svc, err := New(t.Context(), cfg, func(string) string { return "id.key" }, slog.New(slog.NewJSONHandler(&logs, nil)),
		Options{Queue: queue, ForeignDelay: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNB'"))
	if err != nil {
		t.Fatal(err)
	}
	const count = 4
	for i := range count {
		job := envelopeIn(t, "test", fmt.Sprintf("%d1111111-1111-4111-8111-111111111111", i),
			map[string]any{"endpoint": "retail-sftp", "fileName": fmt.Sprintf("%d.edi", i), "archiveSha256": string(ref)})
		if _, err := queue.Send(t.Context(), DefaultQueue, job, 0); err != nil {
			t.Fatal(err)
		}
	}
	ctx, stop := context.WithCancel(t.Context())
	over := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(over) }()
	defer func() { stop(); <-over }()
	wait := func(what string, ok func() bool) {
		t.Helper()
		for deadline := time.Now().Add(60 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			mu.Lock()
			yes := ok()
			mu.Unlock()
			if yes {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("not in a minute: %s; files %v, dead %+v\n%s", what, files, queue.Dead(DefaultQueue), logs.String())
			}
		}
	}
	// More tries than the 5 a job has, each of 2 uploads.
	wait("the gateway refuses", func() bool { return refused > count*(5+1)*2 })
	mu.Lock()
	ready = true
	mu.Unlock()
	wait("every file is delivered", func() bool { return len(files) == count && files["/retail/out/0.edi"] })
	if dead := queue.Dead(DefaultQueue); len(dead) != 0 {
		t.Errorf("given up: %+v", dead)
	}
	if n := strings.Count(logs.String(), `"errorCode":"SFTPGO_OUT_FOLDER"`); n != 1 {
		t.Errorf("the log says %d times that the files wait, want once:\n%s", n, logs.String())
	}

	// After a day, or without the time of sending, the job runs out of attempts as any other.
	late := gatewayError{errors.New("full"), 0}
	for name, at := range map[string]time.Time{"a day later": time.Now().Add(-gatewayFor), "without a time": {}} {
		if err := svc.waitForGateway(t.Context(), jobs.ClaimedJob{EnqueuedAt: at}, "x", late); errors.Is(err, jobs.ErrBusy) {
			t.Errorf("%s: %v", name, err)
		}
	}
	resting := gatewayError{errors.New("refused"), time.Hour}
	err = svc.waitForGateway(t.Context(), jobs.ClaimedJob{EnqueuedAt: time.Now()}, "x", resting)
	if after, ok := retry.AfterOf(err); !errors.Is(err, jobs.ErrBusy) || !ok || after < time.Hour {
		t.Errorf("while the deliveries rest: %v, again in %v; want after the rest", err, after)
	}
}

// What the SFTP gateway's hook and sweeper do shows in the metrics an operator is alerted by: the calls
// by how they ended, the files that wait and since when, and the users nobody can look at.
func TestTheGatewaysMetrics(t *testing.T) {
	uploaded := time.Now().Add(-2 * time.Hour)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/files") {
			_, _ = io.WriteString(w, "UNB'")
			return
		}
		switch r.URL.Query().Get("path") {
		case "/retail/in":
			_, _ = io.WriteString(w, `[{"name":".waiting","mode":2147484141}]`)
		case "/retail/in/.waiting":
			_, _ = fmt.Fprintf(w, `[{"name":"%d-a.edi","size":4,"mode":420},{"name":"%d-b.edi","size":4,"mode":420}]`,
				uploaded.UnixNano(), time.Now().UnixNano())
		case "/retail/out":
			_, _ = fmt.Fprintf(w, `[{"name":"1.edi","mode":420,"last_modified":%q},{"name":"2.edi","mode":420,"last_modified":%q},{"name":".3.edi.part","mode":420}]`,
				uploaded.Format(time.RFC3339), uploaded.Add(-untakenFor).Format(time.RFC3339))
		default: // globex has no folder there
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gateway.Close()
	cfg := &Config{
		ArchiveDir:       t.TempDir(),
		Intake:           &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		CertificateCheck: &CertCheckConfig{Off: true},
		SFTPGateway: &SFTPGatewayConfig{Username: "sftpgo", Password: secret.Ref{Env: "HOOK_PASSWORD"},
			Endpoints: map[string]string{"retail": "retail-sftp", "globex": "globex-sftp"},
			Sweep:     &SweepConfig{URL: gateway.URL, APIKey: secret.Ref{Env: "API_KEY"}, Account: "libredi-sweeper", Interval: Duration(time.Hour)}},
	}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	registry := obs.NewRegistry()
	var logs strings.Builder
	env := map[string]string{"INTAKE_TOKEN": "intake-token", "HOOK_PASSWORD": "hook-password", "API_KEY": "id.key"}
	svc, err := New(t.Context(), cfg, func(k string) string { return env[k] }, slog.New(slog.NewJSONHandler(&logs, nil)), Options{Metrics: registry})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	for _, line := range []string{`libredi_sftp_gateway_uploads_total{outcome="denied"} 0`, `libredi_sftp_gateway_uploads_total{outcome="crowded"} 0`} {
		if !strings.Contains(registry.Render(), line) {
			t.Errorf("before the first call, no %s", line)
		}
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodPost, HookPath, nil)
	r.SetBasicAuth("sftpgo", "another password")
	svc.Handler(http.NotFoundHandler()).ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("the hook answers %d", w.Code)
	}

	ctx, stop := context.WithCancel(t.Context())
	over := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(over) }()
	value := func(name string) string {
		m := regexp.MustCompile(`(?m)^` + regexp.QuoteMeta(name) + ` (.*)$`).FindStringSubmatch(registry.Render())
		if m == nil {
			return "none"
		}
		return m[1]
	}
	for deadline := time.Now().Add(20 * time.Second); value("libredi_sftp_gateway_unswept_users") != "1" ||
		value(`libredi_sftp_gateway_untaken_files{endpoint="retail-sftp",environment="test"}`) != "2"; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("no sweep:\n%s", registry.Render())
		}
	}
	stop()
	<-over
	if got, err := strconv.ParseFloat(value(`libredi_sftp_gateway_oldest_untaken_seconds{endpoint="retail-sftp",environment="test"}`), 64); err != nil ||
		got < untakenFor.Seconds()+7199 || got > untakenFor.Seconds()+7300 {
		t.Errorf("the oldest file nobody took is %v seconds old", got)
	}
	if n := strings.Count(logs.String(), "files wait in the out folder"); n != 1 || strings.Contains(logs.String(), "SFTPGO_OUT_FOLDER") {
		t.Errorf("the files nobody takes are said %d times:\n%s", n, logs.String())
	}
	if got := value(`libredi_sftp_gateway_uploads_total{outcome="denied"}`); got != "1" {
		t.Errorf("%s calls denied, want 1", got)
	}
	if got := value("libredi_sftp_gateway_waiting_files"); got != "2" {
		t.Errorf("%s files wait, want the 2 the intake did not take", got)
	}
	if got, err := strconv.ParseFloat(value("libredi_sftp_gateway_oldest_waiting_seconds"), 64); err != nil || got < 7199 || got > 7300 {
		t.Errorf("the oldest waits for %v s (%v), want two hours", got, err)
	}
	if got := value(`libredi_sftp_gateway_swept_total{outcome="failed"}`); got != "1" {
		t.Errorf("%s files failed, want the first, at which the sweep of the user stopped", got)
	}
}

// A mailbox configured before its senders were checked by default (no authServId) stays off,
// with an error in the log and in a gauge, and the other endpoints start (#489).
func TestAMailboxWithoutAuthServIDIsDisabledAlone(t *testing.T) {
	dir := t.TempDir()
	cfg := &Config{
		ArchiveDir:       dir,
		Intake:           &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		CertificateCheck: &CertCheckConfig{Off: true}, // so that the only poller would be the mailbox's
		Endpoints: []Endpoint{
			{Name: "old-mailbox", Kind: KindIMAP, Poll: &PollConfig{Interval: Duration(time.Hour)},
				IMAP: &email.IMAPConfig{Server: email.Server{Host: "imap.mail.example", User: "edi",
					Password: secret.Ref{Env: "MAIL_PASSWORD"}}, AllowedSenders: []string{"@partner.example"}}},
			{Name: "erp-out", Kind: KindFolder, Folder: &dropfolder.Config{Dir: dir}},
		},
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("the configuration must still load: %v", err)
	}
	var logs strings.Builder
	registry := obs.NewRegistry()
	env := map[string]string{"INTAKE_TOKEN": "intake-token", "MAIL_PASSWORD": "not-a-real-password"}
	svc, err := New(context.Background(), cfg, func(k string) string { return env[k] },
		slog.New(slog.NewJSONHandler(&logs, nil)), Options{Metrics: registry})
	if err != nil {
		t.Fatalf("one mailbox stopped the service: %v", err)
	}
	defer svc.Close()
	if len(svc.pollers) != 0 || svc.senders[senderKey("test", "erp-out")] == nil {
		t.Fatalf("%d pollers, senders %v: want the mailbox off and the folder on", len(svc.pollers), svc.senders)
	}
	if !strings.Contains(logs.String(), `"errorCode":"SENDER_CHECK_NOT_CONFIGURED"`) ||
		!strings.Contains(logs.String(), `"endpoint":"old-mailbox"`) {
		t.Fatalf("no error in the log: %s", logs.String())
	}
	if !strings.Contains(registry.Render(), `libredi_connector_endpoint_disabled{endpoint="old-mailbox",environment="test"} 1`) {
		t.Fatalf("no gauge: %s", registry.Render())
	}
}

// A mail refused for its sender is counted by reason, and logged without who sent it (#662).
func TestARefusedMailIsCountedByReasonWithoutItsSender(t *testing.T) {
	var logs strings.Builder
	registry := obs.NewRegistry()
	s := &Service{log: slog.New(slog.NewJSONHandler(&logs, nil)), metrics: newServiceMetrics(registry, 1)}
	mailbox := s.endpoint("test", "partner-mail")
	mailbox.mailbox()
	s.mailRefused(mailbox, email.Refusal{Code: email.RefusedAuthentication, Reason: email.ReasonNotChecked,
		From: "orders@partner.example", MessageID: "1@partner.example"})
	s.mailRefused(mailbox, email.Refusal{Code: email.RefusedSender, From: "someone@else.example"})
	for _, want := range []string{`libredi_connector_mails_refused_total{endpoint="partner-mail",environment="test",reason="not_checked"} 1`,
		`libredi_connector_mails_refused_total{endpoint="partner-mail",environment="test",reason="sender_not_allowed"} 1`,
		// Every reason starts at zero: Prometheus sees the first refusal.
		`libredi_connector_mails_refused_total{endpoint="partner-mail",environment="test",reason="result_temperror"} 0`} {
		if !strings.Contains(registry.Render(), want) {
			t.Errorf("no %s in %s", want, registry.Render())
		}
	}
	if got := logs.String(); !strings.Contains(got, `"errorCode":"SENDER_NOT_AUTHENTICATED","reason":"not_checked"`) ||
		strings.Contains(got, ".example") {
		t.Errorf("log: %s", got)
	}
	silent := &Service{log: s.log}
	silent.mailRefused(silent.endpoint("test", "partner-mail"), email.Refusal{Code: email.RefusedSender}) // no metrics: no panic
}

// A mail whose end is sent when the service stops, and that the mail server has not answered yet, is
// not given back to be sent a second time by the next replica: its message fails, and says that a
// person has to ask the recipient (#723).
func TestAMailWithoutAnAnswerWhenTheServiceStopsIsNotSentAgain(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	ended := make(chan struct{}, 9)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				_, _ = io.WriteString(conn, "220 silent.test\r\n")
				in, inMail := bufio.NewReader(conn), false
				for {
					line, err := in.ReadString('\n')
					switch {
					case err != nil:
						return
					case inMail && line == ".\r\n":
						ended <- struct{}{} // and not a word
					case inMail:
					case strings.HasPrefix(line, "DATA"):
						inMail = true
						_, _ = io.WriteString(conn, "354 go on\r\n")
					default:
						_, _ = io.WriteString(conn, "250 ok\r\n")
					}
				}
			}()
		}
	}()
	cfg := &Config{ReplicaID: "r1", ArchiveDir: t.TempDir(), Deliver: &DeliverConfig{}, CertificateCheck: &CertCheckConfig{Off: true},
		Intake: &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		Endpoints: []Endpoint{{Name: "partner-mail", Kind: KindSMTP, SMTP: &SMTPEndpoint{To: []string{"orders@partner.example"},
			SMTPConfig: email.SMTPConfig{From: "edi@libredi.example", Server: email.Server{Host: "127.0.0.1",
				Port: ln.Addr().(*net.TCPAddr).Port, TLS: email.TLSNone}}}}}}
	queue := &jobs.Memory{}
	svc, err := New(t.Context(), cfg, func(string) string { return "intake-token" }, slog.New(slog.DiscardHandler), Options{Queue: queue})
	if err != nil {
		t.Fatal(err)
	}
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := queue.Send(t.Context(), DefaultQueue, envelope(t, "11111111-1111-4111-8111-111111111111",
		map[string]any{"endpoint": "partner-mail", "fileName": "orders.edi", "archiveSha256": string(ref)}), 0); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, 50*time.Millisecond); close(done) }()
	<-ended
	cancel()
	<-done
	results, err := queue.Claim(t.Context(), ResultQueue, 10, time.Minute)
	if err != nil || len(results) != 1 || !strings.Contains(string(results[0].Message), `"code":"UNCONFIRMED"`) {
		t.Fatalf("results %+v, %v; want one, UNCONFIRMED", results, err)
	}
	if s, _ := queue.Stats(t.Context(), DefaultQueue); s.Depth != 0 || s.InFlight != 0 || len(ended) != 0 {
		t.Fatalf("queue %+v, %d more mails; want the delivery ended after one", s, len(ended))
	}
}

func TestMailFailuresHaveTheirCode(t *testing.T) {
	for err, code := range map[error]string{email.ErrUnconfirmed: "UNCONFIRMED", email.ErrMailTooLarge: "TOO_LARGE",
		email.ErrLogin: "AUTHENTICATION_FAILED"} {
		if r := classify(retry.Permanent(fmt.Errorf("%w: 535 secret of the relay", err))); r.Code != code || strings.Contains(r.Message, "secret") {
			t.Errorf("%v: %+v, want %s", err, r, code)
		}
	}
	bad := Endpoint{Name: "mail", Kind: KindSMTP, SMTP: &SMTPEndpoint{SMTPConfig: email.SMTPConfig{From: "edi@libredi.example",
		Server: email.Server{Host: "smtp.example"}}, To: []string{"orders@partner.example", `"a> SIZE=1"@partner.example`}}}
	if err := bad.validate(); err == nil || !strings.Contains(err.Error(), "smtp to") {
		t.Errorf("validate = %v, want the address named", err)
	}
}
