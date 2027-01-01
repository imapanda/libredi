package conntest

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/service"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// relay is a mail server that takes one login, and fails the test when a mail is sent to it.
type relay struct{ t *testing.T }

func (r relay) NewSession(*smtp.Conn) (smtp.Session, error) { return relaySession(r), nil }

type relaySession struct{ t *testing.T }

func (relaySession) AuthMechanisms() []string { return []string{sasl.Plain} }
func (relaySession) Auth(string) (sasl.Server, error) {
	return sasl.NewPlainServer(func(_, user, pass string) error {
		if user == "edi" && pass == password {
			return nil
		}
		return errors.New("denied")
	}), nil
}
func (s relaySession) Mail(string, *smtp.MailOptions) error {
	s.t.Error("the check of an endpoint sent a mail")
	return nil
}
func (relaySession) Rcpt(string, *smtp.RcptOptions) error { return nil }
func (relaySession) Data(io.Reader) error                 { return nil }
func (relaySession) Reset()                               {}
func (relaySession) Logout() error                        { return nil }

func startRelay(t *testing.T, notAfter time.Time) (int, string) {
	t.Helper()
	tlsConfig, caFile := pki(t, notAfter)
	srv := smtp.NewServer(relay{t})
	srv.Domain, srv.TLSConfig = "localhost", tlsConfig
	ln := listen(t)
	go func() { _ = srv.Serve(ln) }()
	return port(ln), caFile
}

// byName runs the check of a configuration and returns what it found of each endpoint.
func byName(t *testing.T, cfg *service.Config, opener Opener) map[string]Check {
	t.Helper()
	found := map[string]Check{}
	for _, c := range CheckConfigured(t.Context(), cfg, env, opener) {
		if _, twice := found[c.Name]; twice {
			t.Errorf("two checks for %s", c.Name)
		}
		found[c.Name] = c
	}
	return found
}

func want(t *testing.T, found map[string]Check, name, level, text string) {
	t.Helper()
	c, ok := found[name]
	switch {
	case !ok:
		t.Errorf("%s: not checked, among %v", name, found)
	case c.Level != level || !strings.Contains(c.Message, text):
		t.Errorf("%s: %s %q, want %s with %q", name, c.Level, c.Message, level, text)
	case level != Pass && c.Next == "":
		t.Errorf("%s: no next step", name)
	}
}

func writeFile(t *testing.T, content string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestTheConfiguredEndpointsAreCheckedWithTheirOwnSecrets(t *testing.T) {
	sftpPort, fingerprint := startSFTP(t)
	relayPort, caFile := startRelay(t, time.Now().Add(90*24*time.Hour))
	oldPort, oldCA := startRelay(t, time.Now().Add(10*24*time.Hour))
	closed := listen(t)
	closedPort := port(closed)
	_ = closed.Close()

	sftpTo := func(p int, ref secret.Ref) *remote.SFTPConfig {
		return &remote.SFTPConfig{Host: "127.0.0.1", Port: p, User: "edi", Password: ref, HostKeyFingerprint: fingerprint}
	}
	smtpTo := func(p int, ca string, ref secret.Ref) *service.SMTPEndpoint {
		return &service.SMTPEndpoint{SMTPConfig: email.SMTPConfig{From: "edi@libredi.test", Server: email.Server{
			Host: "127.0.0.1", Port: p, User: "edi", Password: ref, CAFile: ca}}, To: []string{"ops@libredi.test"}}
	}
	poll := &service.PollConfig{Interval: service.Duration(time.Minute), Dir: "/"}
	push := &service.PushConfig{Dir: "/"}
	pinned := *sftpTo(sftpPort, secret.Ref{Env: "PW"})
	pinned.HostKeyFingerprint = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	wrong := secret.Ref{File: writeFile(t, "wrong")}
	cfg := &service.Config{ArchiveDir: t.TempDir(), Endpoints: []service.Endpoint{
		// Without an id of the api: the connection test of the console refuses its secrets.
		{Name: "by-variable", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(sftpPort, secret.Ref{Env: "PW"}), Poll: poll},
		{Name: "by-file", Kind: service.KindSFTP, Environment: "production", SFTP: sftpTo(sftpPort, secret.Ref{File: writeFile(t, password+"\n")}), Push: push},
		{Name: "stored", ID: "12", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(sftpPort, secret.Ref{Stored: "password"}), Push: push},
		{Name: "not-stored", ID: "13", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(sftpPort, secret.Ref{Stored: "password"}), Push: push},
		{Name: "wrong-password", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(sftpPort, wrong), Push: push},
		{Name: "no-variable", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(sftpPort, secret.Ref{Env: "UNSET"}), Push: push},
		{Name: "no-file", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(sftpPort, secret.Ref{File: filepath.Join(t.TempDir(), "none")}), Push: push},
		{Name: "down", Kind: service.KindSFTP, Environment: "test", SFTP: sftpTo(closedPort, secret.Ref{Env: "PW"}), Push: push},
		{Name: "other-key", Kind: service.KindSFTP, Environment: "test", SFTP: &pinned, Push: push},
		{Name: "relay", Kind: service.KindSMTP, Environment: "test", SMTP: smtpTo(relayPort, caFile, secret.Ref{Env: "PW"})},
		{Name: "relay-stored", ID: "120", Kind: service.KindSMTP, Environment: "test", SMTP: smtpTo(relayPort, caFile, secret.Ref{Stored: "password"})},
		{Name: "relay-refuses", Kind: service.KindSMTP, Environment: "test", SMTP: smtpTo(relayPort, caFile, wrong)},
		{Name: "relay-untrusted", Kind: service.KindSMTP, Environment: "test", SMTP: smtpTo(relayPort, "", secret.Ref{Env: "PW"})},
		{Name: "relay-expires", Kind: service.KindSMTP, Environment: "test", SMTP: smtpTo(oldPort, oldCA, secret.Ref{Env: "PW"})},
		{Name: "relay-down", Kind: service.KindSMTP, Environment: "test", SMTP: smtpTo(closedPort, caFile, secret.Ref{Env: "PW"})},
	}}
	found := byName(t, cfg, &fakeOpener{})
	if len(found) != len(cfg.Endpoints) {
		t.Errorf("%d checks for %d endpoints", len(found), len(cfg.Endpoints))
	}
	want(t, found, "test/by-variable", Pass, "sftp answers (dns, tcp, ssh-host-key, authentication, list)")
	want(t, found, "production/by-file", Pass, "sftp answers")
	want(t, found, "test/stored", Pass, "sftp answers")
	want(t, found, "test/not-stored", Fail, "SECRET_UNAVAILABLE")
	want(t, found, "test/wrong-password", Fail, "AUTHENTICATION_FAILED")
	want(t, found, "test/no-variable", Fail, "SECRET_UNAVAILABLE")
	want(t, found, "test/no-file", Fail, "SECRET_UNAVAILABLE")
	want(t, found, "test/down", Fail, "CONNECT_FAILED")
	want(t, found, "test/other-key", Fail, "HOST_KEY_MISMATCH")
	want(t, found, "test/relay", Pass, "smtp answers (dns, tcp, tls, authentication)")
	want(t, found, "test/relay-stored", Fail, "SECRET_UNAVAILABLE")
	want(t, found, "test/relay-refuses", Fail, "AUTHENTICATION_FAILED")
	want(t, found, "test/relay-untrusted", Fail, "TLS_UNTRUSTED")
	want(t, found, "test/relay-expires", Warn, "expires in 9 days")
	want(t, found, "test/relay-down", Fail, "CONNECT_FAILED")
	for name, c := range found {
		if strings.Contains(c.Message+c.Next, password) || strings.Contains(c.Message, "127.0.0.1") {
			t.Errorf("%s quotes a secret or an address: %q", name, c.Message)
		}
	}
}

func TestAMailboxWhoseSendersAreNotCheckedIsReported(t *testing.T) {
	server := email.Server{Host: "imap.partner.test", User: "edi", Password: secret.Ref{Env: "PW"}}
	found := byName(t, &service.Config{Endpoints: []service.Endpoint{
		{Name: "off", Kind: service.KindIMAP, Environment: "production", Poll: &service.PollConfig{Interval: service.Duration(time.Minute)},
			IMAP: &email.IMAPConfig{Server: server, AllowedSenders: []string{"@partner.test"}}},
	}}, nil)
	// Said without any connection: the mailbox is not polled, whatever its server answers.
	want(t, found, "production/off", Fail, "SENDER_CHECK_NOT_CONFIGURED")
	if !strings.Contains(found["production/off"].Next, "authServId") {
		t.Errorf("next = %q", found["production/off"].Next)
	}
}

func TestADropFolderMustBeWritable(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root writes everywhere")
	}
	folder := func(name, dir string) service.Endpoint {
		return service.Endpoint{Name: name, Kind: service.KindFolder, Environment: "test", Folder: &dropfolder.Config{Dir: dir}}
	}
	open, closed := t.TempDir(), t.TempDir()
	if err := os.Chmod(closed, 0o500); err != nil {
		t.Fatal(err)
	}
	found := byName(t, &service.Config{Endpoints: []service.Endpoint{
		folder("open", open), folder("closed", closed), folder("missing", filepath.Join(open, "none")),
	}}, nil)
	want(t, found, "test/open", Pass, "folder answers")
	want(t, found, "test/closed", Fail, "may not write")
	want(t, found, "test/missing", Fail, "FOLDER_MISSING")
	if left, err := os.ReadDir(open); err != nil || len(left) != 0 {
		t.Errorf("the check left %v in the folder, %v", left, err)
	}
}

func TestAWebhookIsCheckedWithoutAPost(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("the check called the webhook") }))
	defer srv.Close()
	hook := func(ref secret.Ref) *service.Config {
		return &service.Config{Endpoints: []service.Endpoint{{Name: "erp", Kind: service.KindWebhook, Environment: "test",
			Webhook: &webhook.Config{URL: srv.URL + "/hooks", Secret: ref, AllowHTTP: true}}}}
	}
	want(t, byName(t, hook(secret.Ref{Env: "PW"}), nil), "test/erp", Pass, "webhook answers (dns, tcp)")
	// A receiver that answers is no use without the secret that signs what it gets.
	want(t, byName(t, hook(secret.Ref{Env: "UNSET"}), nil), "test/erp", Fail, "not available to the connectors")
	want(t, byName(t, hook(secret.Ref{Stored: "secret"}), &fakeOpener{}), "test/erp", Fail, "not available to the connectors")
}

func TestTheIntakeTokenIsChecked(t *testing.T) {
	now := time.Now()
	token := func(role string, expires time.Time, environments ...string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/auth/me" || r.Header.Get("Authorization") != "Bearer "+password {
				t.Errorf("%s with %q", r.URL.Path, r.Header.Get("Authorization"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "0123456789abcdef", "name": "connectors intake", "role": role,
				"environments": environments, "createdAt": now, "expiresAt": expires, "retiresAt": nil, "revokedAt": nil})
		}
	}
	year := now.AddDate(1, 0, 0)
	cases := map[string]struct {
		api                     http.HandlerFunc
		test, production, words string
	}{
		"good":       {token("operator", year, "test", "production"), Pass, Pass, "takes the connectors' token"},
		"ends soon":  {token("operator", now.Add(72*time.Hour), "test", "production"), Warn, Warn, "stops working on"},
		"viewer":     {token("viewer", year, "test", "production"), Fail, Fail, "viewer"},
		"test only":  {token("operator", year, "test"), Pass, Fail, ""},
		"expired":    {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusUnauthorized) }, Fail, Fail, "expired or was revoked"},
		"api fails":  {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusBadGateway) }, Fail, Fail, "answers 502"},
		"not an api": {func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) }, Fail, Fail, "cannot be read"},
		// The token goes to the api alone, wherever an answer points.
		"redirects": {func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", http.StatusFound) }, Fail, Fail, "answers 302"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(c.api)
			defer srv.Close()
			found := byName(t, &service.Config{
				Intake:      &service.IntakeConfig{URL: srv.URL, Token: secret.Ref{Env: "PW"}, Environment: "test"},
				SFTPGateway: &service.SFTPGatewayConfig{Environments: map[string]string{"retail": "production"}},
			}, nil)
			want(t, found, "intake/test", c.test, c.words)
			want(t, found, "intake/production", c.production, c.words)
		})
	}
	t.Run("no token", func(t *testing.T) {
		found := byName(t, &service.Config{Intake: &service.IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "UNSET"}, Environment: "test"}}, nil)
		want(t, found, "intake/test", Fail, "cannot read their intake token")
	})
	t.Run("no api", func(t *testing.T) {
		found := byName(t, &service.Config{Intake: &service.IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "PW"}, Environment: "test"}}, nil)
		want(t, found, "intake/test", Fail, "does not answer the connectors")
	})
}

// The api refuses a file that comes through an endpoint it does not have (422), and the connectors
// set it aside: the names must match before the first file.
func TestTheEndpointsFilesComeThroughMustBeInTheAPI(t *testing.T) {
	asked := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked[r.URL.Path]++
		switch r.URL.Path {
		case "/auth/me":
			_ = json.NewEncoder(w).Encode(map[string]any{"role": "operator", "environments": []string{"test", "production"}})
		case "/environments/test/endpoints":
			_, _ = w.Write([]byte(`{"items": [{"name": "sftp-gateway"}, {"name": "erp-out"}]}`))
		default:
			_, _ = w.Write([]byte(`{"items": []}`))
		}
	}))
	defer srv.Close()
	dir := t.TempDir()
	folder := func(name, env string, poll bool) service.Endpoint {
		e := service.Endpoint{Name: name, Kind: service.KindFolder, Environment: env, Folder: &dropfolder.Config{Dir: dir}}
		if poll {
			e.Poll = &service.PollConfig{Interval: service.Duration(time.Minute)}
		}
		return e
	}
	found := byName(t, &service.Config{
		Intake: &service.IntakeConfig{URL: srv.URL + "/", Token: secret.Ref{Env: "PW"}, Environment: "test"},
		SFTPGateway: &service.SFTPGatewayConfig{
			Endpoints:    map[string]string{"retail": "sftp-gateway", "wholesale": "sftp-wholesale", "erp": "sftp-wholesale"},
			Environments: map[string]string{"wholesale": "production", "erp": "production"},
		},
		// Only an endpoint that polls records files: erp-in is a destination.
		Endpoints: []service.Endpoint{folder("erp-out", "test", true), folder("erp-in", "test", false)},
	}, nil)
	want(t, found, "intake/test", Pass, "takes the connectors' token")
	want(t, found, "intake/production", Fail, "no endpoint of these names in production, and refuses their files: sftp-wholesale")
	// One question for each environment, whatever the number of endpoints.
	for path, n := range asked {
		if n != 1 {
			t.Errorf("%s asked %d times", path, n)
		}
	}
}

func TestACheckThatIsStoppedEnds(t *testing.T) {
	ln := listen(t) // accepts, and never answers
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	checks := CheckConfigured(ctx, &service.Config{Endpoints: []service.Endpoint{{Name: "silent", Kind: service.KindSFTP, Environment: "test",
		SFTP: &remote.SFTPConfig{Host: "127.0.0.1", Port: port(ln), User: "edi", Password: secret.Ref{Env: "PW"}, HostKeyFingerprint: "SHA256:AAAA"},
		Push: &service.PushConfig{Dir: "/"}}}}, env, nil)
	if len(checks) != 1 || checks[0].Level != Fail || !strings.Contains(checks[0].Message, "TIMEOUT") {
		t.Errorf("checks = %+v", checks)
	}
}
