package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	genjobs "github.com/imapanda/libredi/services/connectors/internal/generated/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
)

// #437: every endpoint serves one environment, its own or the intake's; a name may be used
// once per environment.
func TestEndpointsServeOneEnvironment(t *testing.T) {
	const intake = `"intake":{"url":"http://api","environment":"test","token":{"env":"T"}},`
	for name, c := range map[string]struct {
		body string
		want string // part of the error; empty means valid
	}{
		"one name in two environments": {`{"archiveDir":"/a",` + intake + `"endpoints":[
			{"name":"erp-orders","kind":"folder","folder":{"dir":"/t"}},
			{"name":"erp-orders","environment":"production","kind":"folder","folder":{"dir":"/p"}}]}`, ""},
		"one name twice in one environment": {`{"archiveDir":"/a",` + intake + `"endpoints":[
			{"name":"erp-orders","kind":"folder","folder":{"dir":"/t"}},
			{"name":"erp-orders","environment":"test","kind":"folder","folder":{"dir":"/p"}}]}`,
			`endpoint "erp-orders" is defined twice in the environment test`},
		"no environment and no intake": {`{"archiveDir":"/a","endpoints":[
			{"name":"erp-orders","kind":"folder","folder":{"dir":"/t"}}]}`, "needs an environment"},
		"an environment the api does not have": {`{"archiveDir":"/a","endpoints":[
			{"name":"erp-orders","environment":"staging","kind":"folder","folder":{"dir":"/t"}}]}`,
			`environment "staging" is not test or production`},
		"an intake of another environment": {`{"archiveDir":"/a","intake":{"url":"http://api","environment":"prod","token":{"env":"T"}},"endpoints":[]}`,
			"intake.environment must be test or production"},
		"one folder polled by two endpoints": {`{"archiveDir":"/a",` + intake + `"endpoints":[
			{"name":"erp-out","kind":"folder","folder":{"dir":"/srv/erp/out"},"poll":{"interval":"10s"}},
			{"name":"erp-out","environment":"production","kind":"folder","folder":{"dir":"/srv/erp/out/"},"poll":{"interval":"10s"}}]}`,
			"poll the same folder /srv/erp/out"},
		"a gateway user of another environment": {`{"archiveDir":"/a",` + intake + `"endpoints":[],
			"sftpGateway":{"username":"sftpgo","password":{"env":"P"},"environments":{"retail":"prod"}}}`,
			`user "retail": "prod" is not test or production`},
	} {
		_, err := loadConfig(t, c.body)
		switch {
		case c.want == "" && err != nil:
			t.Errorf("%s: %v", name, err)
		case c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)):
			t.Errorf("%s: got %v, want an error with %q", name, err, c.want)
		}
	}
}

func envelopeIn(t *testing.T, environment, messageID string, payload map[string]any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(map[string]any{"type": DeliverJobType, "version": 1, "messageId": messageID,
		"environment": environment, "enqueuedAt": time.Now().UTC().Format(time.RFC3339), "payload": payload})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// #437: a test delivery goes to the test endpoint of that name, a production one to the
// production endpoint, and a job naming an endpoint of the other environment only is not
// sent anywhere: it fails at once with WRONG_ENVIRONMENT.
func TestDeliveriesGoOnlyToAnEndpointOfTheirEnvironment(t *testing.T) {
	root := t.TempDir()
	testDir, prodDir, onlyProd := filepath.Join(root, "test"), filepath.Join(root, "prod"), filepath.Join(root, "only-prod")
	for _, d := range []string{testDir, prodDir, onlyProd} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	cfg := &Config{
		ArchiveDir: filepath.Join(root, "archive"),
		Intake:     &IntakeConfig{URL: "http://api.invalid", Token: secret.Ref{Env: "T"}, Environment: "test"},
		Deliver:    &DeliverConfig{},
		Endpoints: []Endpoint{
			{Name: "erp-orders", Kind: KindFolder, Folder: &dropfolder.Config{Dir: testDir}},
			{Name: "erp-orders", Environment: "production", Kind: KindFolder, Folder: &dropfolder.Config{Dir: prodDir}},
			{Name: "partner-out", Environment: "production", Kind: KindFolder, Folder: &dropfolder.Config{Dir: onlyProd}},
		},
	}
	for i := range cfg.Endpoints {
		if err := cfg.Endpoints[i].Folder.Validate(); err != nil {
			t.Fatal(err)
		}
	}
	queue := &jobs.Memory{} // instead of a database: Validate would want one for deliver
	svc, err := New(t.Context(), cfg, func(string) string { return "tok" }, slog.New(slog.NewTextHandler(io.Discard, nil)),
		Options{Queue: queue})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	defer func() { cancel(); <-done }()

	put := func(content string) string {
		ref, _, err := svc.archive.Put(t.Context(), strings.NewReader(content))
		if err != nil {
			t.Fatal(err)
		}
		return string(ref)
	}
	testRef, prodRef := put("UNH+1+ORDERS+TEST'"), put("UNH+1+ORDERS+PROD'")
	for _, j := range []json.RawMessage{
		envelopeIn(t, "test", "11111111-1111-4111-8111-111111111111",
			map[string]any{"endpoint": "erp-orders", "fileName": "orders.edi", "archiveSha256": testRef}),
		envelopeIn(t, "production", "22222222-2222-4222-8222-222222222222",
			map[string]any{"endpoint": "erp-orders", "fileName": "orders.edi", "archiveSha256": prodRef}),
		envelopeIn(t, "test", "33333333-3333-4333-8333-333333333333",
			map[string]any{"endpoint": "partner-out", "fileName": "desadv.edi", "archiveSha256": testRef}),
	} {
		if _, err := queue.Send(t.Context(), DefaultQueue, j, 0); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, "the deliveries", func() bool {
		s, _ := queue.Stats(t.Context(), DefaultQueue)
		return s.Depth == 0 && s.InFlight == 0
	})
	for dir, want := range map[string]string{testDir: "UNH+1+ORDERS+TEST'", prodDir: "UNH+1+ORDERS+PROD'"} {
		if b, err := os.ReadFile(filepath.Join(dir, "orders.edi")); err != nil || string(b) != want {
			t.Errorf("%s holds %q, %v; want %q", dir, b, err, want)
		}
	}
	if entries, _ := os.ReadDir(onlyProd); len(entries) != 0 {
		t.Fatalf("a test delivery reached the production endpoint: %v", entries)
	}
	results, err := queue.Claim(t.Context(), ResultQueue, 10, time.Minute)
	if err != nil || len(results) != 3 {
		t.Fatalf("results %d, %v", len(results), err)
	}
	codes := map[string]string{}
	for _, r := range results {
		var env genjobs.JobEnvelope
		if err := json.Unmarshal(r.Message, &env); err != nil {
			t.Fatal(err)
		}
		code := ""
		if e, ok := env.Payload["error"].(map[string]any); ok {
			code, _ = e["code"].(string)
		}
		codes[*env.MessageID] = env.Payload["outcome"].(string) + " " + code
	}
	want := map[string]string{
		"11111111-1111-4111-8111-111111111111": "delivered ",
		"22222222-2222-4222-8222-222222222222": "delivered ",
		"33333333-3333-4333-8333-333333333333": "failed WRONG_ENVIRONMENT",
	}
	for id, w := range want {
		if codes[id] != w {
			t.Errorf("message %s: %q, want %q", id, codes[id], w)
		}
	}
}

// #437: a file received at an endpoint is recorded in the endpoint's environment, and an
// upload to the SFTP gateway in its user's.
func TestReceivedFilesAreRecordedInTheEnvironmentOfTheirEndpoint(t *testing.T) {
	var got []api.ArchivedFile
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var f api.ArchivedFile
		_ = json.NewDecoder(r.Body).Decode(&f)
		got = append(got, f)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"msg-1"}`))
	}))
	defer srv.Close()
	cfg := &Config{Intake: &IntakeConfig{URL: srv.URL, Token: secret.Ref{Env: "T"}, Environment: "test"},
		SFTPGateway: &SFTPGatewayConfig{Environments: map[string]string{"retail-prod": "production"}}}
	in, err := newIntake(cfg.Intake, func(string) string { return "tok" }, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	ref := archive.Ref(strings.Repeat("ab", 32))
	prod := Endpoint{Name: "partner-sftp", Environment: "production"}
	if _, err := receive(t.Context(), in, cfg.EndpointEnvironment(prod), prod.Name, "", receivedFile{"a.edi", "", ref, 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := receive(t.Context(), in, cfg.EndpointEnvironment(Endpoint{Name: "erp-out"}), "erp-out", "", receivedFile{"b.csv", "", ref, 1}); err != nil {
		t.Fatal(err)
	}
	gateway := &sftpgateway.APIIntake{Client: in, Environment: cfg.GatewayEnvironment}
	for _, user := range []string{"retail-prod", "retail-test"} {
		if _, err := gateway.Receive(t.Context(), sftpgateway.Upload{User: user, Path: "/in/o.edi", Ref: ref, Size: 1,
			IdempotencyKey: "sftp:" + user}); err != nil {
			t.Fatal(err)
		}
	}
	if len(got) != 4 || got[0].Environment != "production" || got[1].Environment != "test" ||
		got[2].Environment != "production" || got[3].Environment != "test" {
		t.Fatalf("environments recorded: %+v", got)
	}
}

// Two connectors deployments, one per environment, share the database and its queue: each
// gives back the jobs of the other's environment, their attempts not counted, and each job is
// delivered by the deployment that serves it. A job of an environment a deployment serves, for
// an endpoint it does not know, still fails at once.
func TestTwoDeploymentsOnePerEnvironmentShareTheQueue(t *testing.T) {
	root := t.TempDir()
	testDir, prodDir := filepath.Join(root, "test"), filepath.Join(root, "prod")
	for _, d := range []string{testDir, prodDir} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	queue := &jobs.Memory{}
	deployment := func(env, dir string) *Service {
		cfg := &Config{
			ArchiveDir: filepath.Join(root, "archive"),
			Intake:     &IntakeConfig{URL: "http://api.invalid", Token: secret.Ref{Env: "T"}, Environment: env},
			Deliver:    &DeliverConfig{},
			Endpoints:  []Endpoint{{Name: "erp-orders", Environment: env, Kind: KindFolder, Folder: &dropfolder.Config{Dir: dir}}},
		}
		if err := cfg.Endpoints[0].Folder.Validate(); err != nil {
			t.Fatal(err)
		}
		svc, err := New(t.Context(), cfg, func(string) string { return "tok" }, slog.New(slog.NewTextHandler(io.Discard, nil)),
			Options{Queue: queue, ForeignDelay: 5 * time.Millisecond})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { svc.Run(ctx, time.Second); close(done) }()
		t.Cleanup(func() { cancel(); <-done })
		return svc
	}
	test, _ := deployment("test", testDir), deployment("production", prodDir)
	put := func(content string) string {
		ref, _, err := test.archive.Put(t.Context(), strings.NewReader(content))
		if err != nil {
			t.Fatal(err)
		}
		return string(ref)
	}
	testRef, prodRef := put("UNH+1+ORDERS+TEST'"), put("UNH+1+ORDERS+PROD'")
	for _, j := range []json.RawMessage{
		envelopeIn(t, "test", "11111111-1111-4111-8111-111111111111",
			map[string]any{"endpoint": "erp-orders", "fileName": "orders.edi", "archiveSha256": testRef}),
		envelopeIn(t, "production", "22222222-2222-4222-8222-222222222222",
			map[string]any{"endpoint": "erp-orders", "fileName": "orders.edi", "archiveSha256": prodRef}),
		envelopeIn(t, "test", "33333333-3333-4333-8333-333333333333",
			map[string]any{"endpoint": "nowhere", "fileName": "orders.edi", "archiveSha256": testRef}),
	} {
		if _, err := queue.Send(t.Context(), DefaultQueue, j, 0); err != nil {
			t.Fatal(err)
		}
	}
	// Wait for what the jobs do, not for an empty queue: a job one deployment just gave back
	// waits a moment, out of sight, and the queue looks empty meanwhile.
	wants := map[string]string{testDir: "UNH+1+ORDERS+TEST'", prodDir: "UNH+1+ORDERS+PROD'"}
	eventually(t, "the deliveries and the dead letter", func() bool {
		for dir, want := range wants {
			if b, err := os.ReadFile(filepath.Join(dir, "orders.edi")); err != nil || string(b) != want {
				return false
			}
		}
		return len(queue.Dead(DefaultQueue)) > 0
	})
	eventually(t, "the queue empty", func() bool {
		s, _ := queue.Stats(t.Context(), DefaultQueue)
		return s.Depth == 0 && s.InFlight == 0
	})
	if dead := queue.Dead(DefaultQueue); len(dead) != 1 || !strings.Contains(dead[0].Reason, "nowhere") || dead[0].Attempts != 1 {
		t.Fatalf("dead letters %+v; want only the job for an unknown endpoint, at its first attempt", dead)
	}
}

// A job of an environment no deployment took for foreignWait fails where it is, as before, and
// at once when the queue gives no time of sending.
func TestAJobNoDeploymentTakesFailsInTheEnd(t *testing.T) {
	s := &Service{serves: map[string]bool{"production": true}, foreignWait: DefaultForeignWait,
		foreignDelay: time.Millisecond, senders: map[string]sender{
			senderKey("production", "erp-orders"): func(context.Context, Delivery) error { return nil },
		}}
	job := jobs.ClaimedJob{Message: envelopeIn(t, "test", "44444444-4444-4444-8444-444444444444",
		map[string]any{"endpoint": "erp-orders", "fileName": "orders.edi", "archiveSha256": strings.Repeat("a", 64)})}
	job.EnqueuedAt = time.Now()
	if err := s.handle(t.Context(), job, jobs.JobContext{}); !errors.Is(err, jobs.ErrBusy) {
		t.Fatalf("a fresh job of another environment: %v; want it given back", err)
	}
	for name, at := range map[string]time.Time{"a job no deployment took": time.Now().Add(-DefaultForeignWait - time.Minute),
		"a job without a time of sending": {}} {
		job.EnqueuedAt = at
		if err := s.handle(t.Context(), job, jobs.JobContext{}); !errors.Is(err, errWrongEnvironment) || !retry.IsPermanent(err) {
			t.Fatalf("%s: %v; want WRONG_ENVIRONMENT", name, err)
		}
	}
}

// #872: a backlog says nothing of the deployment that serves an environment. Its jobs are left to it
// as long as it was there in the last foreignWait, however long ago they were sent.
func TestABacklogIsLeftToTheDeploymentThatServesIt(t *testing.T) {
	s := &Service{serves: map[string]bool{"test": true}, foreignWait: DefaultForeignWait, foreignDelay: time.Millisecond,
		senders: map[string]sender{senderKey("test", "erp-orders"): func(context.Context, Delivery) error { return nil }}}
	job := jobs.ClaimedJob{EnqueuedAt: time.Now().Add(-5 * time.Hour), Message: envelopeIn(t, "production", "44444444-4444-4444-8444-444444444444",
		map[string]any{"endpoint": "erp-orders", "fileName": "orders.edi", "archiveSha256": strings.Repeat("a", 64)})}
	ago := func(d time.Duration) time.Time { return time.Now().Add(-d) }
	for _, c := range []struct {
		name       string
		from, seen time.Time
		left       bool
	}{
		{"its deployment there a moment ago", ago(5 * time.Hour), ago(time.Minute), true},
		{"its deployment gone for long", ago(5 * time.Hour), ago(DefaultForeignWait + time.Minute), false},
		{"no deployment seen since this one started", ago(DefaultForeignWait + time.Minute), time.Time{}, false},
		{"this one just started", ago(time.Minute), time.Time{}, true},
	} {
		s.elsewhere = elsewhere{from: c.from, last: map[string]time.Time{"production": c.seen}}
		if err := s.handle(t.Context(), job, jobs.JobContext{}); errors.Is(err, jobs.ErrBusy) != c.left || retry.IsPermanent(err) == c.left {
			t.Errorf("%s: %v, want the job left to it: %v", c.name, err, c.left)
		}
	}
}

// fakePresence is the presence of one deployment, in the database all share.
type fakePresence struct {
	db   *fakePresences
	mine []string
}

type fakePresences struct {
	mu    sync.Mutex
	there map[string]int
	err   error
}

func (f *fakePresence) Announce(_ context.Context, names ...string) error {
	f.db.mu.Lock()
	defer f.db.mu.Unlock()
	if f.db.err != nil {
		return f.db.err
	}
	for _, n := range f.mine {
		f.db.there[n]--
	}
	for _, n := range names {
		f.db.there[n]++
	}
	f.mine = names
	return nil
}

func (f *fakePresence) Present(_ context.Context, name string) (bool, error) {
	f.db.mu.Lock()
	defer f.db.mu.Unlock()
	return f.db.there[name] > 0, f.db.err
}

// Each deployment says which environments it delivers for, and the others that share its queue leave
// their jobs to it: as long as it takes jobs, and not when they are on another queue, nor for ever
// while the database does not answer.
func TestDeploymentsSeeEachOther(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := &fakePresences{there: map[string]int{}}
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		var stuck atomic.Bool
		deployment := func(queue, environment string) *Service {
			s := &Service{log: slog.New(slog.DiscardHandler), queueNm: queue, serves: map[string]bool{environment: true}}
			wg.Go(func() {
				s.lookElsewhere(ctx, &fakePresence{db: db}, func() bool { return environment != "production" || !stuck.Load() })
			})
			return s
		}
		test, other := deployment(DefaultQueue, "test"), deployment("another_queue", "test")
		production := deployment(DefaultQueue, "production")
		long := time.Now().Add(-24 * time.Hour)
		see := func(when string, s *Service, environment string, want bool) {
			t.Helper()
			synctest.Wait()
			if got := s.elsewhere.mayCome(environment, long, DefaultForeignWait); got != want {
				t.Errorf("%s: an old job of %s left to its deployment: %v, want %v", when, environment, got, want)
			}
		}
		time.Sleep(time.Hour)
		see("both there", test, "production", true)
		see("both there", production, "test", true)
		see("on another queue", other, "production", false)
		if !test.elsewhere.mayCome("production", long, time.Second) {
			t.Error("with a wait shorter than the time between two looks: production's job is not left to its deployment")
		}
		stuck.Store(true)
		time.Sleep(20 * time.Minute)
		see("production takes no jobs for a moment", test, "production", true)
		time.Sleep(20 * time.Minute)
		see("production takes no jobs any more", test, "production", false)
		see("production takes no jobs any more", production, "test", true)
		stuck.Store(false)
		time.Sleep(time.Minute)
		see("production takes jobs again", test, "production", true)
		db.mu.Lock()
		db.err = errors.New("no database")
		db.mu.Unlock()
		time.Sleep(time.Hour)
		see("the database does not answer", test, "production", false)
		stop()
		wg.Wait()
	})
}

// A job given back for another deployment waits longer the longer it has waited, a minute at
// most, so a backlog of the other environment's jobs is not offered again every few seconds.
func TestTheWaitOfAJobForAnotherDeploymentGrows(t *testing.T) {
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
