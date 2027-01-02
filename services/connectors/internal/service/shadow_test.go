package service

import (
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// outbound is a configuration with an endpoint of every transport, and what stands for the
// outside: one server per endpoint, which counts who connects, and the drop folder of an ERP.
type outbound struct {
	cfg       *Config
	intake    *fakeIntake
	connected map[string]*atomic.Int64 // by endpoint
	erp       string
	copies    string
}

func everyOutboundPath(t *testing.T) *outbound {
	t.Helper()
	root := t.TempDir()
	o := &outbound{connected: map[string]*atomic.Int64{}, erp: filepath.Join(root, "erp"), copies: filepath.Join(root, "copies"),
		intake: &fakeIntake{archive: &archive.Filesystem{Root: filepath.Join(root, "archive")}}}
	for _, dir := range []string{o.erp, o.copies} {
		if err := os.Mkdir(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	api := httptest.NewServer(o.intake)
	t.Cleanup(api.Close)
	outside := func(endpoint string) int {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		count := &atomic.Int64{}
		o.connected[endpoint] = count
		go func() {
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				count.Add(1)
				_ = conn.Close()
			}
		}()
		t.Cleanup(func() { _ = ln.Close() })
		return ln.Addr().(*net.TCPAddr).Port
	}
	password := secret.Ref{Env: "ENDPOINT_SECRET"}
	poll := func(dir string) *PollConfig { return &PollConfig{Interval: Duration(time.Second), Dir: dir} }
	relay := func(name string) email.SMTPConfig {
		return email.SMTPConfig{From: "edi@libredi.example", Server: email.Server{Host: "127.0.0.1", Port: outside(name), TLS: email.TLSNone}}
	}
	o.cfg = &Config{
		ArchiveDir: filepath.Join(root, "archive"),
		Intake:     &IntakeConfig{URL: api.URL, Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "production"},
		Deliver:    &DeliverConfig{Concurrency: 8},
		Endpoints: []Endpoint{
			{Name: "partner-sftp", Kind: KindSFTP, Poll: poll("/out"), Push: &PushConfig{Dir: "/in"}, SFTP: &remote.SFTPConfig{
				Host: "127.0.0.1", Port: outside("partner-sftp"), User: "u", Password: password, HostKeyFingerprint: "SHA256:" + strings.Repeat("A", 43)}},
			{Name: "partner-ftp", Kind: KindFTP, Poll: poll("/out"), Push: &PushConfig{Dir: "/in"}, FTP: &remote.FTPConfig{
				Host: "127.0.0.1", Port: outside("partner-ftp"), User: "u", Password: password}},
			{Name: "partner-mailbox", Kind: KindIMAP, Poll: poll(""), IMAP: &email.IMAPConfig{AllowedSenders: []string{"@partner.example"},
				RequireAuthentication: email.AuthNone, Server: email.Server{Host: "127.0.0.1", Port: outside("partner-mailbox"), User: "u", Password: password}}},
			{Name: "partner-mail", Kind: KindSMTP, SMTP: &SMTPEndpoint{To: []string{"edi@partner.example"}, SMTPConfig: relay("partner-mail")}},
			{Name: "ops-alerts", Environment: "test", Kind: KindSMTP, SMTP: &SMTPEndpoint{To: []string{"ops@libredi.example"}, Body: BodyInlineText, SMTPConfig: relay("ops-alerts")}},
			{Name: "erp-hook", Kind: KindWebhook, Webhook: &webhook.Config{AllowHTTP: true, Secret: password,
				URL: "http://127.0.0.1:" + strconv.Itoa(outside("erp-hook")) + "/hook"}},
			{Name: "erp-orders", Kind: KindFolder, Folder: &dropfolder.Config{Dir: o.erp, Pickup: dropfolder.PickupMarker}},
			{Name: "copies", Kind: KindFolder, Folder: &dropfolder.Config{Dir: o.copies}, Poll: poll("")},
		},
	}
	// A transport added to Endpoint must be tried here too: this fails until it is.
	tried := map[string]bool{}
	for i := range o.cfg.Endpoints {
		if err := o.cfg.Endpoints[i].validate(); err != nil {
			t.Fatalf("%s: %v", o.cfg.Endpoints[i].Name, err)
		}
		v := reflect.ValueOf(o.cfg.Endpoints[i])
		for f := range v.NumField() {
			if v.Field(f).Kind() == reflect.Pointer && !v.Field(f).IsNil() {
				tried[v.Type().Field(f).Name] = true
			}
		}
	}
	endpoint := reflect.TypeFor[Endpoint]()
	for f := range endpoint.NumField() {
		if field := endpoint.Field(f); field.Type.Kind() == reflect.Pointer && !tried[field.Name] {
			t.Errorf("no endpoint tries the transport %s: add one, and see that the shadow mode holds it", field.Name)
		}
	}
	return o
}

// run starts the service and delivers one file to each of its destinations.
func (o *outbound) run(t *testing.T, secrets map[string]string, opt Options) (*Service, *jobs.Memory) {
	t.Helper()
	queue := &jobs.Memory{}
	opt.Queue = queue
	getenv := func(k string) string { return secrets[k] }
	svc, err := New(t.Context(), o.cfg, getenv, slog.New(slog.NewTextHandler(io.Discard, nil)), opt)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range o.cfg.Endpoints {
		if e.sends() {
			o.send(t, queue, o.cfg.EndpointEnvironment(e), e.Name, "orders.edi", string(ref))
		}
	}
	return svc, queue
}

func (o *outbound) send(t *testing.T, queue *jobs.Memory, environment, endpoint, name, ref string) {
	t.Helper()
	if _, err := queue.Send(t.Context(), DefaultQueue, envelopeIn(t, environment, "11111111-1111-4111-8111-111111111111",
		map[string]any{"endpoint": endpoint, "fileName": name, "archiveSha256": ref}), 0); err != nil {
		t.Fatal(err)
	}
}

func drained(t *testing.T, queue *jobs.Memory) {
	t.Helper()
	eventually(t, "the deliveries", func() bool {
		s, _ := queue.Stats(t.Context(), DefaultQueue)
		return s.Depth == 0 && s.InFlight == 0
	})
}

// filesUnder lists the files below dir, by their path in it.
func filesUnder(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			rel, _ := filepath.Rel(dir, path)
			out = append(out, rel)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(out)
	return out
}

// deliveredUnder is filesUnder without the record of who has each name.
func deliveredUnder(t *testing.T, shadow string) []string {
	return slices.DeleteFunc(filesUnder(t, shadow), func(name string) bool { return strings.HasPrefix(name, ".names/") })
}

// Without the shadow mode, every endpoint of everyOutboundPath is reached: what the next test sees
// not reached is not out of reach by mistake.
func TestEveryOutboundPathIsReachedWithoutShadowMode(t *testing.T) {
	o := everyOutboundPath(t)
	o.run(t, map[string]string{"INTAKE_TOKEN": "intake-token", "ENDPOINT_SECRET": "not-a-real-secret"}, Options{})
	for _, name := range slices.Sorted(maps.Keys(o.connected)) {
		eventually(t, "a connection to "+name, func() bool { return o.connected[name].Load() > 0 })
	}
	eventually(t, "the ERP's file and its marker", func() bool { return len(filesUnder(t, o.erp)) == 2 })
}

// #159: in shadow mode nothing reaches anyone, by any transport, in any environment: no server is
// connected to, to deliver, to poll or to check its certificate, no folder of the ERP is written
// to, and no secret of an endpoint is needed. What would have left is in the shadow folder, and
// the copies that come in by a folder are still processed.
func TestShadowModeReachesNoEndpoint(t *testing.T) {
	o := everyOutboundPath(t)
	shadow := t.TempDir()
	registry := obs.NewRegistry()
	if err := os.WriteFile(filepath.Join(o.copies, "order.edi"), []byte("UNB'"), 0o600); err != nil {
		t.Fatal(err)
	}
	svc, queue := o.run(t, map[string]string{"INTAKE_TOKEN": "intake-token"}, Options{Shadow: shadow, Metrics: registry})
	drained(t, queue)
	time.Sleep(1200 * time.Millisecond) // longer than the interval of every poll
	eventually(t, "the copy taken in", func() bool { o.intake.mu.Lock(); defer o.intake.mu.Unlock(); return len(o.intake.received) == 1 })
	if dead := queue.Dead(DefaultQueue); len(dead) != 0 {
		t.Errorf("deliveries failed: %+v", dead)
	}
	want := []string{"production/erp-hook/orders.edi", "production/erp-orders/orders.edi", "production/partner-ftp/orders.edi",
		"production/partner-mail/orders.edi", "production/partner-sftp/orders.edi", "test/ops-alerts/orders.edi"}
	if got := deliveredUnder(t, shadow); !slices.Equal(got, want) {
		t.Errorf("the shadow folder holds %v, want %v", got, want)
	}
	for _, name := range want {
		if b, err := os.ReadFile(filepath.Join(shadow, name)); err != nil || string(b) != "UNH+1+ORDERS'" {
			t.Errorf("%s holds %q, %v", name, b, err)
		}
	}
	if svc.checker != nil {
		t.Error("the certificates and host keys of the endpoints are checked")
	}
	if len(svc.pollers) != 1 {
		t.Errorf("%d pollers, want the folder of the copies only", len(svc.pollers))
	}
	for name, count := range o.connected {
		if n := count.Load(); n != 0 {
			t.Errorf("%s was connected to %d times", name, n)
		}
	}
	if got := filesUnder(t, o.erp); len(got) != 0 {
		t.Errorf("the ERP's folder holds %v", got)
	}
	if !strings.Contains(registry.Render(), "libredi_connector_shadow_mode 1\n") {
		t.Error("the metrics do not say the shadow mode is on")
	}
}

// The way out is closed where every delivery passes, not only where the endpoints of the
// configuration are registered: a destination that anything else adds is in the shadow folder too.
func TestShadowModeHoldsADestinationOfAnyOrigin(t *testing.T) {
	o := everyOutboundPath(t)
	shadow := t.TempDir()
	svc, queue := o.run(t, map[string]string{"INTAKE_TOKEN": "intake-token"}, Options{Shadow: shadow})
	drained(t, queue)
	svc.senders[senderKey("production", "added-elsewhere")] = func(context.Context, Delivery) error {
		t.Error("the destination was reached")
		return nil
	}
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNH+1+ORDERS'"))
	if err != nil {
		t.Fatal(err)
	}
	o.send(t, queue, "production", "added-elsewhere", "orders.edi", string(ref))
	drained(t, queue)
	if got := deliveredUnder(t, shadow); !slices.Contains(got, "production/added-elsewhere/orders.edi") {
		t.Errorf("the shadow folder holds %v", got)
	}
}

// The result of a delivery says that the file went to the shadow folder, for the history of its
// message (#806); without the mode, it says nothing of it.
func TestTheResultSaysThatTheFileWentToTheShadowFolder(t *testing.T) {
	validate := resultSchema(t)
	for _, shadow := range []string{t.TempDir(), ""} {
		o := everyOutboundPath(t)
		if shadow == "" {
			o.cfg.Endpoints = slices.DeleteFunc(o.cfg.Endpoints, func(e Endpoint) bool { return e.Name != "erp-orders" })
		}
		_, queue := o.run(t, map[string]string{"INTAKE_TOKEN": "intake-token"}, Options{Shadow: shadow})
		o.send(t, queue, "production", "nowhere", "orders.edi", strings.Repeat("a", 64))
		drained(t, queue)
		results, err := queue.Claim(t.Context(), ResultQueue, 20, time.Minute)
		if err != nil || len(results) < 2 {
			t.Fatalf("%d results, %v", len(results), err)
		}
		for _, r := range results {
			var env struct{ Payload map[string]any }
			if err := json.Unmarshal(r.Message, &env); err != nil {
				t.Fatal(err)
			}
			if err := validate.Validate(any(env.Payload)); err != nil {
				t.Errorf("%s: %v", r.Message, err)
			}
			said, want := env.Payload["shadow"], any(nil)
			if shadow != "" && env.Payload["outcome"] == "delivered" {
				want = true
			}
			if said != want {
				t.Errorf("shadow %q, outcome %v: the result says shadow %v, want %v", shadow, env.Payload["outcome"], said, want)
			}
		}
	}
}

// An endpoint a job names wrongly fails in shadow mode as in production: the pilot finds it.
func TestShadowModeStillRefusesAnUnknownEndpoint(t *testing.T) {
	o := everyOutboundPath(t)
	shadow := t.TempDir()
	_, queue := o.run(t, map[string]string{"INTAKE_TOKEN": "intake-token"}, Options{Shadow: shadow})
	drained(t, queue)
	before := deliveredUnder(t, shadow)
	ref := strings.Repeat("a", 64)
	o.send(t, queue, "production", "nowhere", "orders.edi", ref)
	o.send(t, queue, "test", "partner-sftp", "orders.edi", ref)          // production's only
	o.send(t, queue, "production", "partner-mailbox", "orders.edi", ref) // not a destination
	drained(t, queue)
	if dead := queue.Dead(DefaultQueue); len(dead) != 3 {
		t.Errorf("%d jobs refused, want 3: %+v", len(dead), dead)
	}
	if got := deliveredUnder(t, shadow); !slices.Equal(got, before) {
		t.Errorf("the shadow folder holds %v, want %v", got, before)
	}
}

// Nobody takes the files of the shadow folder away: a file name used again, as a flow whose names
// are as configured does, keeps every file, those of the same content too (the same order sent
// twice to the ERP is what a pilot must see), and a retry of a delivery writes its file once.
func TestShadowModeKeepsEveryFileOfAName(t *testing.T) {
	a := &archive.Memory{}
	s := &Service{archive: a, shadow: t.TempDir()}
	put := func(content string) string {
		ref, _, err := a.Put(t.Context(), strings.NewReader(content))
		if err != nil {
			t.Fatal(err)
		}
		return string(ref)
	}
	long := strings.Repeat("é", 95) + "orders.csv" // 200 bytes
	for _, name := range []string{"orders.csv", long} {
		first := Delivery{MessageID: "m-1", Endpoint: "erp", FileName: name, Ref: put("ORDER;1\n")}
		second := Delivery{MessageID: "m-2", Endpoint: "erp", FileName: name, Ref: put("ORDER;2\n")}
		again := Delivery{MessageID: "m-3", Endpoint: "erp", FileName: name, Ref: first.Ref}
		for _, d := range []Delivery{first, second, again, first, second, again} { // each delivered, then retried
			if err := s.writeShadow(t.Context(), "production", d); err != nil {
				t.Fatal(err)
			}
		}
	}
	files := deliveredUnder(t, s.shadow)
	if len(files) != 6 {
		t.Fatalf("the shadow folder holds %v, want three files of each name", files)
	}
	contents := map[string]int{}
	for _, file := range files {
		if !strings.HasSuffix(file, "orders.csv") {
			t.Errorf("%s does not end as the name of the file", file)
		}
		if err := dropfolder.CheckDeliveryName(filepath.Base(file)); err != nil {
			t.Error(err)
		}
		b, _ := os.ReadFile(filepath.Join(s.shadow, file))
		contents[string(b)]++
	}
	if contents["ORDER;1\n"] != 4 || contents["ORDER;2\n"] != 2 {
		t.Errorf("contents %v", contents)
	}
}

// A delivery stopped after it took its name and before its file was written writes it at the retry.
func TestShadowModeRetryAfterAStopWritesTheFile(t *testing.T) {
	a := &archive.Memory{}
	s := &Service{archive: a, shadow: t.TempDir()}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("ORDER;1\n"))
	d := Delivery{MessageID: "m-1", Endpoint: "erp", FileName: "orders.csv", Ref: string(ref)}
	names := filepath.Join(s.shadow, ".names", "production", "erp")
	if err := os.MkdirAll(names, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(names, "orders.csv"), []byte(deliveryKey(d)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.writeShadow(t.Context(), "production", d); err != nil {
		t.Fatal(err)
	}
	if got := deliveredUnder(t, s.shadow); !slices.Equal(got, []string{"production/erp/orders.csv"}) {
		t.Errorf("the shadow folder holds %v", got)
	}
}

// A folder polled inside the shadow folder would take in what Libredi delivers, for ever.
func TestShadowFolderIsNotPolled(t *testing.T) {
	for dir, ok := range map[string]bool{"/shadow": false, "/shadow/production/erp": false, "/shadow-copies": true, "/copies": true, "/": true} {
		c := &Config{Shadow: true, Endpoints: []Endpoint{{Name: "copies", Folder: &dropfolder.Config{Dir: dir}, Poll: &PollConfig{}}}}
		if err := c.CheckShadow("/shadow"); (err == nil) != ok {
			t.Errorf("%s: %v", dir, err)
		}
	}
}

// The folder of each destination is there from the start, before any delivery: `libredi pilot day`
// then finds an endpoint that received nothing empty, and one that does not exist missing.
func TestShadowModeMakesTheFolderOfEachDestination(t *testing.T) {
	o := everyOutboundPath(t)
	shadow := t.TempDir()
	svc, err := New(t.Context(), o.cfg, func(string) string { return "intake-token" }, slog.New(slog.NewTextHandler(io.Discard, nil)),
		Options{Shadow: shadow, Queue: &jobs.Memory{}})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	for _, e := range o.cfg.Endpoints {
		info, err := os.Stat(filepath.Join(shadow, o.cfg.EndpointEnvironment(e), e.Name))
		if there := err == nil && info.IsDir(); there != e.sends() {
			t.Errorf("%s: its folder is there: %v, and it is a destination: %v", e.Name, there, e.sends())
		}
	}
}

func TestShadowDirIsAFolderThatCanBeWrittenTo(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for value, ok := range map[string]bool{"": true, dir: true, " ": false, "shadow": false, file: false, filepath.Join(dir, "missing"): false} {
		got, err := ShadowDir(func(k string) string { return map[string]string{ShadowVariable: value}[k] })
		if (err == nil) != ok || (ok && got != value) {
			t.Errorf("%q: %q, %v", value, got, err)
		}
	}
	if left := filesUnder(t, dir); !slices.Equal(left, []string{"file"}) {
		t.Errorf("the check left %v", left)
	}
}
