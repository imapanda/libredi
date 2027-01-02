package service

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/circuit"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

func TestAS2FromEnv(t *testing.T) {
	get := func(values map[string]string) func(string) string {
		return func(name string) string { return values[name] }
	}
	if o, err := AS2FromEnv(get(nil)); o != nil || err != nil {
		t.Fatalf("without a gateway: %+v, %v", o, err)
	}
	all := map[string]string{"LIBREDI_AS2_EXCHANGE_DIR": "/x", "LIBREDI_AS2_CONFIG_DIR": "/c", "LIBREDI_AS2_PUBLIC_URL": "https://edi.example.org/as2"}
	o, err := AS2FromEnv(get(all))
	if err != nil || o.RelayPort != 8090 || o.Addresses.Relay != "http://connectors:8090" {
		t.Fatalf("%+v, %v", o, err)
	}
	// A folder that is a link of the operator's is the one it leads to.
	real, link := t.TempDir(), filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	all["LIBREDI_AS2_EXCHANGE_DIR"] = link
	if o, err := AS2FromEnv(get(all)); err != nil || filepath.Base(o.Folders.Exchange) != filepath.Base(real) {
		t.Errorf("%+v, %v", o, err)
	}
	for name, value := range map[string]string{"LIBREDI_AS2_EXCHANGE_DIR": "relative", "LIBREDI_AS2_CONFIG_DIR": "", "LIBREDI_AS2_PUBLIC_URL": "edi.example.org",
		"LIBREDI_AS2_RELAY_URL": "https://connectors", "LIBREDI_AS2_RELAY_PORT": "0"} {
		bad := map[string]string{name: value}
		for k, v := range all {
			if k != name {
				bad[k] = v
			}
		}
		if _, err := AS2FromEnv(get(bad)); err == nil {
			t.Errorf("%s=%q is taken", name, value)
		}
	}
}

// as2Source is the database, for a service without one.
type as2Source struct {
	mu sync.Mutex
	c  as2.Configuration
}

func (s *as2Source) Revision(context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.c.Revision, nil
}

func (s *as2Source) Load(context.Context) (as2.Configuration, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.c, nil
}

func as2Certificate(t *testing.T, identifier string, ours bool) as2.Certificate {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: identifier + " test only"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	k := as2.Certificate{Environment: "test", Identifier: identifier, State: as2.StateCurrent, X509: c, Ours: ours}
	if ours {
		k.Key = key
	}
	return k
}

// The whole path through the service, the test in the place of the AS2 gateway, of the database and of
// the api: a delivery job ends with its receipt in its result, and a received file is recorded.
func TestTheServiceAndTheAS2Gateway(t *testing.T) {
	var mu sync.Mutex
	var recorded []map[string]any
	var keys []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		recorded, keys = append(recorded, body), append(keys, fmt.Sprint(body["idempotencyKey"]))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"44444444-4444-4444-8444-444444444444"}`))
	}))
	defer api.Close()
	root := t.TempDir()
	exchange := filepath.Join(root, "exchange")
	source := &as2Source{c: as2.Configuration{Revision: "1", Certificates: []as2.Certificate{as2Certificate(t, "LIBREDI", true), as2Certificate(t, "ACME", false)},
		Endpoints: []as2.Endpoint{{ID: "12", Environment: "test", Name: "acme-as2", Partner: "7", Active: true,
			Settings: as2.Settings{URL: "https://as2.acme.example/", AS2From: "LIBREDI", AS2To: "ACME"}}}}}
	queue, registry := &jobs.Memory{}, obs.NewRegistry()
	counted := func(metric, labels string) float64 {
		t.Helper()
		v, there := value(t, registry, `libredi_connector_`+metric+`{endpoint="acme-as2",environment="test"`+labels+`}`)
		if !there {
			t.Errorf("no series of %s", metric)
		}
		return v
	}
	svc, err := New(t.Context(), &Config{ArchiveDir: filepath.Join(root, "archive"), Deliver: &DeliverConfig{},
		Intake: &IntakeConfig{URL: api.URL, Token: secret.Ref{Env: "T"}, Environment: "test"}},
		func(string) string { return "tok" }, slog.New(slog.NewTextHandler(io.Discard, nil)),
		Options{Queue: queue, Metrics: registry, AS2: &AS2Options{Folders: as2.Folders{Exchange: exchange, Config: filepath.Join(root, "config")},
			Addresses: as2.Addresses{Public: "https://edi.example.org/as2", Relay: "http://connectors:8090"}, Source: source, Every: 50 * time.Millisecond}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	defer func() { cancel(); <-done }()

	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNB+DESADV'"))
	if err != nil {
		t.Fatal(err)
	}
	send := func(endpoint string) {
		if _, err := queue.Send(t.Context(), DefaultQueue, envelopeIn(t, "test", "11111111-1111-4111-8111-111111111111",
			map[string]any{"endpoint": endpoint, "fileName": "desadv.edi", "archiveSha256": string(ref)}), 0); err != nil {
			t.Fatal(err)
		}
	}
	send("acme-as2")
	outbox := filepath.Join(exchange, "outbox", "12")
	var handed string
	eventually(t, "the file in the outbox", func() bool {
		entries, _ := os.ReadDir(outbox)
		for _, e := range entries {
			if !strings.HasPrefix(e.Name(), ".") {
				handed = e.Name()
			}
		}
		return handed != ""
	})
	delivery, name, _ := strings.Cut(handed, "|")
	if b, err := os.ReadFile(filepath.Join(outbox, handed)); err != nil || string(b) != "UNB+DESADV'" || name != "desadv.edi" {
		t.Fatalf("%s holds %q, %v", handed, b, err)
	}
	// At zero from the start, so that an alert sees the first error.
	for _, metric := range []string{"files_received_total", "files_delivered_total", "poll_errors_total"} {
		if v := counted(metric, ""); v != 0 {
			t.Errorf("%s is %v", metric, v)
		}
	}
	counted("files_quarantined_total", `,code="DAMAGED"`)
	// The gateway takes it, sends it, and has its receipt, in which the partner wrote what it wanted.
	if err := os.Remove(filepath.Join(outbox, handed)); err != nil {
		t.Fatal(err)
	}
	outcome := `{"outcome":"delivered","step":"msg_sent_mdn_received_ok","messageId":"<` + delivery + `@libredi>",` +
		`"disposition":"automatic-action/MDN-sent-automatically; processed/warning: déjà vu\u0007","mic":"abc=, sha-256","at":"2027-01-02T03:04:05Z"}`
	if err := os.WriteFile(filepath.Join(exchange, "outcomes", delivery+".json"), []byte(outcome), 0o600); err != nil {
		t.Fatal(err)
	}
	var result struct {
		Payload resultPayload `json:"payload"`
	}
	eventually(t, "the result", func() bool {
		claimed, _ := queue.Claim(t.Context(), ResultQueue, 1, time.Minute)
		if len(claimed) == 0 {
			return false
		}
		var sent struct {
			Payload any `json:"payload"`
		}
		if err := errors.Join(json.Unmarshal(claimed[0].Message, &result), json.Unmarshal(claimed[0].Message, &sent)); err != nil {
			t.Fatal(err)
		}
		if err := resultSchema(t).Validate(sent.Payload); err != nil {
			t.Errorf("the result breaks its contract: %v", err)
		}
		return true
	})
	want := resultReceipt{Kind: "as2-mdn", MessageID: "<" + delivery + "@libredi>", MIC: "abc=, sha-256", At: "2027-01-02T03:04:05Z",
		Disposition: "automatic-action/MDN-sent-automatically; processed/warning: dj vu"}
	if r := result.Payload; r.Outcome != "delivered" || r.Attempt != 1 || r.Receipt == nil || *r.Receipt != want {
		t.Errorf("result %+v, receipt %+v", r, r.Receipt)
	}

	// Waiting for the gateway is no error: the alert of an endpoint nothing reaches counts them.
	if sent, failed := counted("files_delivered_total", ""), counted("delivery_errors_total", ""); sent != 1 || failed != 0 {
		t.Errorf("%v delivered, %v errors", sent, failed)
	}

	// A file the gateway received: the same content in three messages is three records, for the intake to
	// call the others duplicates.
	content := "UNB+ORDERS'"
	sum := sha256.Sum256([]byte(content))
	inbox := filepath.Join(exchange, "inbox", "12")
	if err := os.MkdirAll(inbox, 0o700); err != nil {
		t.Fatal(err)
	}
	names := []string{"orders.edi", "../or\x00ders.edi", ""} // the partner's word, or nothing
	for i, id := range []string{"<one@acme>", "<two@acme>", "<three@acme>"} {
		base := filepath.Join(inbox, fmt.Sprint("file-", i))
		description := fmt.Sprintf(`{"messageId":%q,"fileName":%s,"size":%d,"sha256":%q,"encrypted":true}`, id, asJSON(names[i]), len(content), hex.EncodeToString(sum[:]))
		if err := errors.Join(os.WriteFile(base+".data", []byte(content), 0o600), os.WriteFile(base+".tmp", []byte(description), 0o600), os.Rename(base+".tmp", base+".json")); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, "the records", func() bool {
		entries, _ := os.ReadDir(inbox)
		return len(entries) == 0
	})
	mu.Lock()
	defer mu.Unlock()
	for i, want := range []string{"orders.edi", "orders.edi", "as2-" + hex.EncodeToString(sum[:])[:12]} {
		if len(recorded) == len(names) && recorded[i]["remoteName"] != want {
			t.Errorf("recorded as %q, want %q", recorded[i]["remoteName"], want)
		}
	}
	if len(recorded) != 3 || keys[0] == keys[1] || recorded[0]["endpointId"] != "acme-as2" || recorded[0]["environment"] != "test" ||
		recorded[0]["archiveSha256"] != hex.EncodeToString(sum[:]) {
		t.Errorf("recorded %v", recorded)
	}
}

// What an administrator turned off holds its own files only: they wait without an error, and are recorded
// once it is on again.
func TestAPartnerTurnedOffHoldsNoOtherOverAS2(t *testing.T) {
	var off atomic.Bool
	off.Store(true)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ EndpointID string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if off.Load() && body.EndpointID == "acme-as2" {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"title":"Conflict","status":409,"code":"PARTNER_INACTIVE"}`))
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"44444444-4444-4444-8444-444444444444"}`))
	}))
	defer api.Close()
	root, registry := t.TempDir(), obs.NewRegistry()
	exchange := filepath.Join(root, "exchange")
	svc, err := New(t.Context(), &Config{ArchiveDir: filepath.Join(root, "archive"), Deliver: &DeliverConfig{},
		Intake: &IntakeConfig{URL: api.URL, Token: secret.Ref{Env: "T"}, Environment: "test"}},
		func(string) string { return "tok" }, silent,
		Options{Queue: &jobs.Memory{}, Metrics: registry, AS2: &AS2Options{Folders: as2.Folders{Exchange: exchange, Config: filepath.Join(root, "config")},
			Addresses: as2.Addresses{Public: "https://edi.example.org/as2", Relay: "http://connectors:8090"}, Source: &as2Source{}, Every: time.Hour}})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	inbox, now := svc.as2.gateway.Inbox, time.Now()
	inbox.Now = func() time.Time { return now }
	names := map[string]string{"12": "acme-as2", "13": "beta-as2"}
	scan := func() int {
		t.Helper()
		taken, err := inbox.Scan(t.Context(), func(id string) (as2.Endpoint, bool) {
			return as2.Endpoint{ID: id, Environment: "test", Name: names[id]}, true
		})
		if err != nil {
			t.Fatal(err)
		}
		return taken
	}
	receive := func(id string) {
		t.Helper()
		content := "UNB+" + id + "'"
		sum := sha256.Sum256([]byte(content))
		folder := filepath.Join(exchange, "inbox", id)
		description := fmt.Sprintf(`{"messageId":"<%s@partner>","fileName":"a.edi","size":%d,"sha256":%q}`, id, len(content), hex.EncodeToString(sum[:]))
		if err := errors.Join(os.MkdirAll(folder, 0o700), os.WriteFile(filepath.Join(folder, "a.data"), []byte(content), 0o600),
			os.WriteFile(filepath.Join(folder, "a.json"), []byte(description), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	receive("12")
	if n := scan(); n != 0 {
		t.Fatalf("%d taken of the partner turned off", n)
	}
	receive("13")
	if n := scan(); n != 1 {
		t.Errorf("%d taken of the other one, want 1", n)
	}
	for metric, want := range map[string]float64{"poll_errors_total": 0, "intake_refusals_total": 0, "intake_turned_off_total": 1} {
		if v, _ := value(t, registry, `libredi_connector_`+metric+`{endpoint="acme-as2",environment="test"}`); v != want {
			t.Errorf("%s is %v, want %v", metric, v, want)
		}
	}
	off.Store(false)
	now = now.Add(turnedOffPause)
	if n := scan(); n != 1 {
		t.Errorf("%d taken once it is on again, want 1", n)
	}
}

func asJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// An api that keeps failing is left alone: no other endpoint archives a file to learn it.
func TestAnAPILeftAloneStopsEveryEndpointOverAS2(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusBadGateway) }))
	defer api.Close()
	in, err := intake.New(intake.Options{URL: api.URL, Token: "tok", Environment: "test",
		Circuit: circuit.New(circuit.Options{Dependency: "api", Failures: 1}),
		Sleep:   func(context.Context, time.Duration) error { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{log: silent}
	for range 2 {
		err = s.recordAS2(t.Context(), in, as2.Endpoint{ID: "12", Name: "acme-as2", Partner: "7", Environment: "test"},
			as2.Message{MessageID: "<1@acme>", FileName: "a.edi"}, archive.Ref(strings.Repeat("a", 64)), 3)
	}
	var open *circuit.OpenError
	if wait, later := retry.AfterOf(err); !errors.As(err, &open) || !later || wait != 0 {
		t.Errorf("%v, a wait of %v: %v", err, wait, later)
	}
}

// An endpoint an admin just added is not known to every replica yet: its first delivery waits for it,
// and one that nobody adds fails after that.
func TestADeliveryWaitsForAnEndpointJustAdded(t *testing.T) {
	now := time.Now()
	svc := &Service{now: func() time.Time { return now }, as2: &as2Endpoints{gateway: &as2.Gateway{}, now: func() time.Time { return now }}}
	job := func(enqueued time.Time) jobs.ClaimedJob {
		return jobs.ClaimedJob{Message: envelopeIn(t, "test", "11111111-1111-4111-8111-111111111111",
			map[string]any{"endpoint": "new-as2", "fileName": "a.edi", "archiveSha256": strings.Repeat("a", 64)}), EnqueuedAt: enqueued}
	}
	if err := svc.handle(t.Context(), job(now.Add(-time.Second)), jobs.JobContext{}); !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("just added: %v", err)
	}
	if err := svc.handle(t.Context(), job(now.Add(-2*appearsWithin)), jobs.JobContext{}); !errors.Is(err, errUnknownEndpoint) {
		t.Errorf("never added: %v", err)
	}
}

// The completion of a job is tried again when the database does not answer, and its result is built each
// time: every one has the receipt.
func TestAReceiptIsInEveryTryOfAResult(t *testing.T) {
	now := time.Now()
	a := &as2Endpoints{now: func() time.Time { return now }}
	a.keep("1", &resultReceipt{MIC: "one"})
	for range 2 {
		if r := a.receipt("1"); r == nil || r.MIC != "one" {
			t.Fatalf("receipt %+v", r)
		}
	}
	now = now.Add(receiptKept + time.Minute)
	a.keep("2", &resultReceipt{MIC: "two"})
	if a.receipt("1") != nil || len(a.receipts) != 1 {
		t.Error("receipts are kept for ever")
	}
}

// A message that the partner may have is tried again less and less often, one that it has not as any other.
func TestAMessageThePartnerMayHaveIsTriedLessAndLess(t *testing.T) {
	for _, tried := range []time.Duration{time.Minute, 30 * time.Minute} {
		for _, err := range []error{as2.ErrNoReceipt, fmt.Errorf("%w: no MIC", as2.ErrReceipt), as2.ErrRefused, as2.ErrInterrupted} {
			if got := jobs.RetryDelayFor(spaced(err, tried), tried); got < tried {
				t.Errorf("%v: again after %v, having tried for %v", err, got, tried)
			}
		}
		for _, err := range []error{as2.ErrAnswer, as2.ErrUnreachable, as2.ErrNotReady} {
			if _, asked := retry.AfterOf(spaced(err, tried)); asked {
				t.Errorf("%v waits for longer than any other", err)
			}
		}
	}
	if err := spaced(retry.Permanent(as2.ErrRefused), time.Minute); !retry.IsPermanent(err) {
		t.Errorf("refused for good, and tried again: %v", err)
	}
}

func TestAS2FailuresHaveACodeAndNoWordOfThePartner(t *testing.T) {
	for _, c := range []struct {
		err  error
		code string
		text string
	}{
		{fmt.Errorf("%w (%s)", as2.ErrNotReady, as2.ProblemKey), "AS2_NOT_READY", ""},
		{fmt.Errorf("%w: %s", as2.ErrRefused, "decryption-failed"), "AS2_REFUSED", "(decryption-failed)."},
		{fmt.Errorf("%w: %s", as2.ErrReceipt, "it has no MIC"), "AS2_RECEIPT_INVALID", "(it has no MIC)."},
		{as2.ErrNoReceipt, "AS2_NO_RECEIPT", ""},
		{fmt.Errorf("%w: it stopped", as2.ErrInterrupted), "AS2_GATEWAY_STOPPED", ""},
		{fmt.Errorf("%w (HTTP 503)", as2.ErrAnswer), "AS2_HTTP_ERROR", ""},
		{as2.ErrUntrusted, "TLS_UNTRUSTED", ""},
		{as2.ErrUnreachable, "UNREACHABLE", ""},
	} {
		if got := classify(c.err); got.Code != c.code || !strings.Contains(got.Message, c.text) {
			t.Errorf("%v: %+v, want %s with %q", c.err, got, c.code, c.text)
		}
	}
}

// announced is what a deployment says it delivers for.
type announced struct{ names chan []string }

func (a announced) Announce(_ context.Context, names ...string) error {
	a.names <- names
	return nil
}
func (a announced) Present(context.Context, string) (bool, error) { return false, nil }

// The environments of the AS2 endpoints, which are in the database, are among those a deployment says it
// delivers for (#872): another one that shares the queue then leaves their jobs to it.
func TestADeploymentSaysTheEnvironmentsOfItsAS2Endpoints(t *testing.T) {
	g, err := newTestAS2(t)
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{queueNm: "deliver", log: silent, serves: map[string]bool{"production": true}}
	first := func() []string {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		said := announced{make(chan []string, 1)}
		done := make(chan struct{})
		go func() { s.lookElsewhere(ctx, said, func() bool { return true }); close(done) }()
		names := <-said.names
		cancel()
		<-done
		return names
	}
	if names := first(); !slices.Equal(names, []string{"deliver:deliver:production"}) {
		t.Errorf("without AS2: %v", names)
	}
	s.as2 = &as2Endpoints{gateway: g, now: time.Now}
	if names := first(); !slices.Equal(names, []string{"deliver:deliver:test", "deliver:deliver:production"}) {
		t.Errorf("with an AS2 endpoint of test: %v", names)
	}
}

// The gateway goes on with what it has when a partner fails one delivery: each of the others still learns
// what became of it, rather than wait for a try of the partner.
func TestADeliveryThatFailsOverAS2HoldsNoOther(t *testing.T) {
	g, err := newTestAS2(t)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	s := &Service{log: silent, retryFor: DefaultRetryFor, now: func() time.Time { return now }}
	s.as2 = &as2Endpoints{gateway: g, now: s.now, open: func(context.Context, string) (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader("UNB+DESADV'")), nil
	}}
	g.Outbox = as2.Outbox{Folders: g.Folders}
	job := func(message string) jobs.ClaimedJob {
		return jobs.ClaimedJob{ID: message, EnqueuedAt: now.Add(-2 * DefaultRetryFor), Message: envelopeIn(t, "test", message,
			map[string]any{"endpoint": "acme-as2", "fileName": "desadv.edi", "archiveSha256": strings.Repeat("a", 64)})}
	}
	bad, good := job("11111111-1111-4111-8111-111111111111"), job("22222222-2222-4222-8222-222222222222")
	// The gateway takes each file and writes its outcome.
	taken := func(job jobs.ClaimedJob, outcome string) {
		t.Helper()
		if err := s.handle(t.Context(), job, jobs.JobContext{}); !errors.Is(err, jobs.ErrBusy) {
			t.Fatalf("handed over: %v", err)
		}
		files, err := filepath.Glob(filepath.Join(g.Folders.Exchange, "outbox", "12", "*|desadv.edi"))
		if err != nil || len(files) != 1 {
			t.Fatalf("the outbox holds %v, %v", files, err)
		}
		delivery, _, _ := strings.Cut(filepath.Base(files[0]), "|")
		if err := errors.Join(os.Remove(files[0]), os.WriteFile(filepath.Join(g.Folders.Exchange, "outcomes", delivery+".json"), []byte(outcome), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	taken(bad, `{"outcome":"failed","step":"msg_send_fail"}`)
	taken(good, `{"outcome":"delivered","step":"msg_sent_mdn_received_ok","messageId":"<m@libredi>","disposition":"automatic-action/MDN-sent-automatically; processed","mic":"abc=, sha-256"}`)
	if err := s.handle(t.Context(), bad, jobs.JobContext{}); !errors.Is(err, as2.ErrNoReceipt) {
		t.Fatalf("the one that failed: %v", err)
	}
	if err := s.handle(t.Context(), good, jobs.JobContext{}); err != nil {
		t.Errorf("the other one: %v", err)
	}
}

// newTestAS2 is a gateway whose database has one endpoint, of test.
func newTestAS2(t *testing.T) (*as2.Gateway, error) {
	root := t.TempDir()
	g := &as2.Gateway{Folders: as2.Folders{Exchange: filepath.Join(root, "x"), Config: filepath.Join(root, "c")}, Leases: &lease.Memory{}, Owner: "r1", Log: silent,
		Addresses: as2.Addresses{Public: "https://edi.example.org/as2", Relay: "http://connectors:8090"},
		Source: &as2Source{c: as2.Configuration{Revision: "1", Certificates: []as2.Certificate{as2Certificate(t, "LIBREDI", true), as2Certificate(t, "ACME", false)},
			Endpoints: []as2.Endpoint{{ID: "12", Environment: "test", Name: "acme-as2", Partner: "7", Active: true,
				Settings: as2.Settings{URL: "https://as2.acme.example/", AS2From: "LIBREDI", AS2To: "ACME"}}}}}}
	return g, g.Refresh(t.Context())
}

// In shadow mode, what an AS2 partner would get is in the shadow folder, and the gateway is given nothing.
// Its endpoints come from the database, not from the configuration that addShadowEndpoint reads.
func TestShadowModeHoldsTheAS2Endpoints(t *testing.T) {
	root, shadow := t.TempDir(), t.TempDir()
	exchange := filepath.Join(root, "exchange")
	source := &as2Source{c: as2.Configuration{Revision: "1", Certificates: []as2.Certificate{as2Certificate(t, "LIBREDI", true), as2Certificate(t, "ACME", false)},
		Endpoints: []as2.Endpoint{{ID: "12", Environment: "test", Name: "acme-as2", Partner: "7", Active: true,
			Settings: as2.Settings{URL: "https://as2.acme.example/", AS2From: "LIBREDI", AS2To: "ACME"}}}}}
	queue := &jobs.Memory{}
	svc, err := New(t.Context(), &Config{ArchiveDir: filepath.Join(root, "archive"), Deliver: &DeliverConfig{},
		Intake: &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "T"}, Environment: "test"}},
		func(string) string { return "tok" }, silent,
		Options{Queue: queue, Shadow: shadow, AS2: &AS2Options{Folders: as2.Folders{Exchange: exchange, Config: filepath.Join(root, "config")},
			Addresses: as2.Addresses{Public: "https://edi.example.org/as2", Relay: "http://connectors:8090"}, Source: source, Every: 50 * time.Millisecond}})
	if err != nil {
		t.Fatal(err)
	}
	run(t, svc)
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNB+DESADV'"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := queue.Send(t.Context(), DefaultQueue, envelopeIn(t, "test", "11111111-1111-4111-8111-111111111111",
		map[string]any{"endpoint": "acme-as2", "fileName": "desadv.edi", "archiveSha256": string(ref)}), 0); err != nil {
		t.Fatal(err)
	}
	drained(t, queue)
	if got := deliveredUnder(t, shadow); !slices.Equal(got, []string{"test/acme-as2/desadv.edi"}) {
		t.Errorf("the shadow folder holds %v", got)
	}
	for _, folder := range []string{"outbox", "outcomes"} {
		if entries, err := os.ReadDir(filepath.Join(exchange, folder)); err == nil && len(entries) > 0 {
			t.Errorf("the gateway was given something: %s holds %d", folder, len(entries))
		}
	}
}
