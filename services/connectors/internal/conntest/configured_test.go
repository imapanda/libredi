package conntest

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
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
		return &smtp.SMTPError{Code: 535, EnhancedCode: smtp.EnhancedCode{5, 7, 8}, Message: "denied"} // as a relay does (RFC 4954)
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
	// Not under a lock: the race detector fails the test if two are reported at once.
	CheckConfigured(t.Context(), cfg, env, opener, false, func(c Check) {
		if _, twice := found[c.Name]; twice {
			t.Errorf("two checks for %s", c.Name)
		}
		found[c.Name] = c
	})
	return found
}

// everyOpener opens the same password for every endpoint, and counts.
type everyOpener struct{}

func (everyOpener) Open(context.Context, string, string) ([]byte, error) {
	return []byte(password), nil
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

// A check of the configuration opens the files that the configuration names, wherever they are, and no
// other: the list stands where the allowed folders do for a test that is asked of the service.
func TestACheckOfTheConfigurationReadsOnlyTheFilesItNames(t *testing.T) {
	ref := func(name string) secret.Ref { return secret.Ref{File: "/srv/" + name} }
	cfg := &service.Config{Endpoints: []service.Endpoint{
		{SFTP: &remote.SFTPConfig{Password: ref("sftp"), PrivateKey: ref("key"), KnownHostsFile: "/srv/known-hosts"}},
		{FTP: &remote.FTPConfig{Password: ref("ftp"), CAFile: "/srv/ftp-ca"}},
		{IMAP: &email.IMAPConfig{Server: email.Server{Password: ref("imap"), CAFile: "/srv/imap-ca"}}},
		{SMTP: &service.SMTPEndpoint{SMTPConfig: email.SMTPConfig{Server: email.Server{Password: ref("smtp"), CAFile: "/srv/smtp-ca"}}}},
		{Folder: &dropfolder.Config{Dir: "/srv/in"}},
	}}
	tester := &Tester{configured: filesOf(cfg)}
	for _, name := range []string{"sftp", "key", "known-hosts", "ftp", "ftp-ca", "imap", "imap-ca", "smtp", "smtp-ca", "in"} {
		if got, err := tester.allowedPath("/srv/" + name); err != nil || got != "/srv/"+name {
			t.Errorf("%s, which the configuration names: %q, %v", name, got, err)
		}
	}
	for _, other := range []string{"/srv/other", "/srv/in/file", "/srv/in/../key", "/etc/passwd", ""} {
		if got, err := tester.allowedPath(other); !errors.Is(err, errPath) {
			t.Errorf("%q, which it does not name: %q, %v", other, got, err)
		}
	}
	// A configuration that names none allows none.
	if got, err := (&Tester{configured: filesOf(&service.Config{})}).allowedPath("/srv/in"); !errors.Is(err, errPath) {
		t.Errorf("without a file in the configuration: %q, %v", got, err)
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
	var mu sync.Mutex
	asked := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked[r.URL.Path]++
		mu.Unlock()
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
	mu.Lock()
	defer mu.Unlock()
	for path, n := range asked {
		if n != 1 {
			t.Errorf("%s asked %d times", path, n)
		}
	}
}

// Each transport, with an endpoint as the install guide and docs/connectors.md write them.
func TestEveryTransportPasses(t *testing.T) {
	sftpPort, fingerprint := startSFTP(t)
	ftpPort, ftpCA := startFTPS(t)
	imapPort, imapCA := startIMAP(t)
	relayPort, relayCA := startRelay(t, time.Now().Add(90*24*time.Hour))
	pw := secret.Ref{Stored: "password"}
	poll := &service.PollConfig{Interval: service.Duration(time.Minute), Dir: "/"}
	mailbox := email.Server{Host: "127.0.0.1", Port: imapPort, User: "edi", Password: pw, CAFile: imapCA}
	dir := t.TempDir()
	found := byName(t, &service.Config{Endpoints: []service.Endpoint{
		{Name: "sftp", ID: "1", Kind: service.KindSFTP, Environment: "test", Poll: poll,
			SFTP: &remote.SFTPConfig{Host: "127.0.0.1", Port: sftpPort, User: "edi", Password: pw, HostKeyFingerprint: fingerprint}},
		{Name: "ftp", ID: "2", Kind: service.KindFTP, Environment: "test", Poll: poll,
			FTP: &remote.FTPConfig{Host: "127.0.0.1", Port: ftpPort, User: "edi", Password: pw, CAFile: ftpCA}},
		// poll.dir means nothing for a mailbox, and service.Load takes it.
		{Name: "imap", ID: "3", Kind: service.KindIMAP, Environment: "test", Poll: poll,
			IMAP: &email.IMAPConfig{Server: mailbox, AllowedSenders: []string{"@partner.test"}, AuthServID: "mx.test"}},
		{Name: "imap-unchecked", ID: "4", Kind: service.KindIMAP, Environment: "test", Poll: poll,
			IMAP: &email.IMAPConfig{Server: mailbox, AllowedSenders: []string{"@partner.test"}, RequireAuthentication: email.AuthNone}},
		{Name: "smtp", ID: "5", Kind: service.KindSMTP, Environment: "test",
			SMTP: &service.SMTPEndpoint{SMTPConfig: email.SMTPConfig{From: "edi@libredi.test",
				Server: email.Server{Host: "127.0.0.1", Port: relayPort, User: "edi", Password: pw, CAFile: relayCA}}}},
		{Name: "smtp-open", Kind: service.KindSMTP, Environment: "test",
			SMTP: &service.SMTPEndpoint{SMTPConfig: email.SMTPConfig{From: "edi@libredi.test",
				Server: email.Server{Host: "127.0.0.1", Port: relayPort, CAFile: relayCA}}}},
		{Name: "folder", Kind: service.KindFolder, Environment: "test", Poll: poll, Folder: &dropfolder.Config{Dir: dir}},
	}}, everyOpener{})
	want(t, found, "test/sftp", Pass, "sftp answers")
	want(t, found, "test/ftp", Pass, "ftp answers (dns, tcp, tls, authentication, list)")
	want(t, found, "test/imap", Pass, "imap answers (dns, tcp, tls, authentication, list)")
	want(t, found, "test/imap-unchecked", Warn, "not checked (requireAuthentication: none)")
	want(t, found, "test/smtp", Pass, "smtp answers (dns, tcp, tls, authentication)")
	want(t, found, "test/smtp-open", Pass, "smtp answers (dns, tcp, tls, session)")
	want(t, found, "test/folder", Pass, "folder answers")
}

// answers accepts every connection, says greeting, again every so often when again is set, and
// never says anything else.
func answers(t *testing.T, greeting string, again time.Duration) int {
	t.Helper()
	ln := listen(t)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				if greeting != "" {
					_, _ = io.WriteString(conn, greeting)
				}
				if again == 0 {
					_, _ = io.Copy(io.Discard, conn)
					return
				}
				for {
					time.Sleep(again)
					if _, err := io.WriteString(conn, greeting); err != nil {
						return
					}
				}
			}()
		}
	}()
	return port(ln)
}

func TestARelayThatRefusesTheSessionIsNotAWrongPassword(t *testing.T) {
	smtpTo := func(name string, p int, user string) service.Endpoint {
		server := email.Server{Host: "127.0.0.1", Port: p, TLS: email.TLSNone, User: user}
		return service.Endpoint{Name: name, Kind: service.KindSMTP, Environment: "test",
			SMTP: &service.SMTPEndpoint{SMTPConfig: email.SMTPConfig{From: "edi@libredi.test", Server: server}}}
	}
	closed := answers(t, "554 5.7.1 not from your address\r\n", 0)
	starttls := smtpTo("starttls", closed, "edi")
	starttls.SMTP.TLS, starttls.SMTP.Password = email.TLSStartTLS, secret.Ref{Env: "PW"}
	// With TLS from the start, the greeting comes once the certificate was checked.
	cfg, ca := pki(t, time.Now().Add(90*24*time.Hour))
	implicit := smtpTo("implicit", greetsOverTLS(t, cfg, "421 4.7.0 too many sessions\r\n"), "edi")
	implicit.SMTP.TLS, implicit.SMTP.Password, implicit.SMTP.CAFile = email.TLSImplicit, secret.Ref{Env: "PW"}, ca
	found := byName(t, &service.Config{Endpoints: []service.Endpoint{smtpTo("closed", closed, ""), starttls, implicit}}, nil)
	want(t, found, "test/closed", Fail, "refuses the session (session, SESSION_REFUSED)")
	want(t, found, "test/starttls", Fail, "refuses the session (tls, SESSION_REFUSED)")
	want(t, found, "test/implicit", Fail, "refuses the session (authentication, SESSION_REFUSED)")
}

// greetsOverTLS says greeting on every connection, over TLS, and closes it.
func greetsOverTLS(t *testing.T, cfg *tls.Config, greeting string) int {
	t.Helper()
	ln := tls.NewListener(listen(t), cfg)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _ = io.WriteString(conn, greeting)
				_ = conn.Close()
			}()
		}
	}()
	return port(ln)
}

// An FTP server answers the same to a folder that is not there and to one that may not be listed: for
// a delivery, which does not list it, this is not known to be a failure.
func TestAnFTPFolderThatCannotBeListedMayStillTakeADelivery(t *testing.T) {
	p, ca := startFTPS(t)
	ftp := func(name string, poll *service.PollConfig, push *service.PushConfig) service.Endpoint {
		return service.Endpoint{Name: name, Kind: service.KindFTP, Environment: "test", Poll: poll, Push: push,
			FTP: &remote.FTPConfig{Host: "127.0.0.1", Port: p, User: "edi", Password: secret.Ref{Env: "PW"}, CAFile: ca}}
	}
	found := byName(t, &service.Config{Endpoints: []service.Endpoint{
		ftp("push", nil, &service.PushConfig{Dir: "/drop"}),
		ftp("poll", &service.PollConfig{Interval: service.Duration(time.Minute), Dir: "/drop"}, nil),
	}}, nil)
	want(t, found, "test/push", Warn, "a delivery works in the second case only")
	want(t, found, "test/poll", Fail, "FOLDER_MISSING")
}

// examined is an IMAP session that says how its mailbox was opened.
type examined struct {
	imapserver.Session
	readOnly *atomic.Int32
}

func (s examined) Select(mailbox string, options *imap.SelectOptions) (*imap.SelectData, error) {
	if options != nil && options.ReadOnly {
		s.readOnly.Add(1)
	}
	return s.Session.Select(mailbox, options)
}

func TestACheckOpensTheMailboxToReadOnly(t *testing.T) {
	cfg, ca := pki(t, time.Now().Add(90*24*time.Hour))
	user := imapmemserver.NewUser("edi", password)
	_ = user.Create("INBOX", nil)
	mem := imapmemserver.New()
	mem.AddUser(user)
	var readOnly atomic.Int32
	srv := imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return examined{mem.NewSession(), &readOnly}, nil, nil
		},
		Caps: imap.CapSet{imap.CapIMAP4rev1: {}},
	})
	ln := tls.NewListener(listen(t), cfg)
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	found := byName(t, &service.Config{Endpoints: []service.Endpoint{{Name: "imap", Kind: service.KindIMAP, Environment: "test",
		Poll: &service.PollConfig{Interval: service.Duration(time.Minute)},
		IMAP: &email.IMAPConfig{AllowedSenders: []string{"@partner.test"}, AuthServID: "mx.test",
			Server: email.Server{Host: "127.0.0.1", Port: port(ln), User: "edi", Password: secret.Ref{Env: "PW"}, CAFile: ca}}}}}, nil)
	want(t, found, "test/imap", Pass, "imap answers")
	if readOnly.Load() != 1 {
		t.Errorf("the mailbox was opened to read only %d times, want 1", readOnly.Load())
	}
}

// A partner that is down often accepts the connection and never answers, or answers each command
// late: a check ends in its time all the same, whatever the transport.
func TestACheckEndsInItsTime(t *testing.T) {
	silent := answers(t, "", 0)
	// A greeting of many lines, each within the idle timeout, that never ends.
	late := answers(t, "220-welcome\r\n", 50*time.Millisecond)
	stuck := opensNothing{}
	pw := secret.Ref{Env: "PW"}
	server := email.Server{Host: "127.0.0.1", Port: silent, User: "edi", Password: pw}
	push := &service.PushConfig{Dir: "/"}
	cfg := &service.Config{Endpoints: []service.Endpoint{
		{Name: "sftp", Kind: service.KindSFTP, Environment: "test", Push: push,
			SFTP: &remote.SFTPConfig{Host: "127.0.0.1", Port: silent, User: "edi", Password: pw, HostKeyFingerprint: "SHA256:AAAA"}},
		{Name: "ftp", Kind: service.KindFTP, Environment: "test", Push: push,
			FTP: &remote.FTPConfig{Host: "127.0.0.1", Port: silent, User: "edi", Password: pw, TLS: remote.FTPPlaintext}},
		{Name: "ftp-late", Kind: service.KindFTP, Environment: "test", Push: push,
			FTP: &remote.FTPConfig{Host: "127.0.0.1", Port: late, User: "edi", Password: pw, TLS: remote.FTPPlaintext}},
		{Name: "imap", Kind: service.KindIMAP, Environment: "test", Poll: &service.PollConfig{},
			IMAP: &email.IMAPConfig{Server: server, AllowedSenders: []string{"@partner.test"}, AuthServID: "mx.test"}},
		{Name: "smtp", Kind: service.KindSMTP, Environment: "test",
			SMTP: &service.SMTPEndpoint{SMTPConfig: email.SMTPConfig{From: "edi@libredi.test", Server: server}}},
		// The database, not the partner, does not answer.
		{Name: "webhook", ID: "7", Kind: service.KindWebhook, Environment: "test",
			Webhook: &webhook.Config{URL: "https://127.0.0.1:1/", Secret: secret.Ref{Stored: "secret"}}},
	}}
	found, done := map[string]Check{}, make(chan struct{})
	go func() {
		defer close(done)
		checker{timeout: 400 * time.Millisecond, total: 30 * time.Second}.run(t.Context(), cfg, env, stuck, func(c Check) { found[c.Name] = c })
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the checks did not end")
	}
	for _, name := range []string{"sftp", "ftp", "ftp-late", "imap", "smtp"} {
		want(t, found, "test/"+name, Fail, "TIMEOUT")
	}
	want(t, found, "test/webhook", Fail, "not available to the connectors")
}

// opensNothing is a database that accepts the question and never answers it.
type opensNothing struct{}

func (opensNothing) Open(ctx context.Context, _, _ string) ([]byte, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// 500 partners, most of them down: the check says something of each, and what it found before its
// time ran out.
func TestManyEndpointsAllGetACheck(t *testing.T) {
	silent, dir := answers(t, "", 0), t.TempDir()
	cfg := &service.Config{}
	for i := range 500 {
		e := service.Endpoint{Name: "partner-" + strconv.Itoa(i), Kind: service.KindSFTP, Environment: "test", Push: &service.PushConfig{Dir: "/"},
			SFTP: &remote.SFTPConfig{Host: "127.0.0.1", Port: silent, User: "edi", Password: secret.Ref{Env: "PW"}, HostKeyFingerprint: "SHA256:AAAA"}}
		if i < 10 {
			e = service.Endpoint{Name: e.Name, Kind: service.KindFolder, Environment: "test", Folder: &dropfolder.Config{Dir: dir}}
		}
		cfg.Endpoints = append(cfg.Endpoints, e)
	}
	count := map[string]int{}
	started := time.Now()
	checker{timeout: 200 * time.Millisecond, total: time.Second}.run(t.Context(), cfg, env, nil, func(c Check) {
		switch {
		case c.Level == Pass:
			count["pass"]++
		case strings.Contains(c.Message, "TIMEOUT"):
			count["timeout"]++
		case strings.Contains(c.Message, "ran out"):
			count["not tested"]++
		default:
			t.Errorf("%s: %s", c.Name, c.Message)
		}
	})
	if count["pass"] != 10 || count["timeout"] == 0 || count["not tested"] == 0 || count["pass"]+count["timeout"]+count["not tested"] != 500 {
		t.Errorf("checks: %v", count)
	}
	if took := time.Since(started); took > 10*time.Second {
		t.Errorf("the checks took %s", took)
	}
	// With the times of CheckConfigured, every one of 500 silent partners is tested.
	if rounds := (500 + checkedAtOnce - 1) / checkedAtOnce; time.Duration(rounds)*checkTimeout > allChecksIn {
		t.Errorf("%d rounds of %s do not fit in %s", rounds, checkTimeout, allChecksIn)
	}
}
