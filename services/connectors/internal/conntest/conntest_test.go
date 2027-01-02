package conntest

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	ftpserver "github.com/fclairamb/ftpserverlib"
	"github.com/pkg/sftp"
	"github.com/spf13/afero"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
)

const password = "not-a-real-password"

func env(name string) string {
	if name == "PW" {
		return password
	}
	return ""
}

// testEnvs are the variables the tests name in their secrets.
var testEnvs = []string{"PW", "WRONG_PW", "UNSET"}

// tester allows the temporary folder, where the tests keep their files.
func tester() *Tester {
	return &Tester{Getenv: env, Timeout: 5 * time.Second, AllowedDirs: []string{os.TempDir()}, AllowedEnvs: testEnvs}
}

func settings(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// steps renders a result as "step:ok" or "step:CODE", for short assertions.
func steps(r Result) string {
	var out []string
	for _, s := range r.Steps {
		if s.OK {
			out = append(out, s.Step+":ok")
		} else {
			out = append(out, s.Step+":"+s.Code)
		}
	}
	return strings.Join(out, " ")
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln
}

func port(ln net.Listener) int { return ln.Addr().(*net.TCPAddr).Port }

func startSFTP(t *testing.T) (int, string) {
	t.Helper()
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(key)
	cfg := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
		if c.User() == "edi" && string(pass) == password {
			return nil, nil
		}
		return nil, errors.New("denied")
	}}
	cfg.AddHostKey(signer)
	mem := sftp.InMemHandler()
	ln := listen(t)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, chans, reqs, err := ssh.NewServerConn(conn, cfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					ch, requests, err := nc.Accept()
					if err != nil {
						return
					}
					go func() {
						for req := range requests {
							ok := req.Type == "subsystem" && string(req.Payload[4:]) == "sftp"
							_ = req.Reply(ok, nil)
							if ok {
								rs := sftp.NewRequestServer(ch, mem)
								_ = rs.Serve()
								_ = rs.Close()
								_ = ch.Close()
							}
						}
					}()
				}
			}()
		}
	}()
	return port(ln), ssh.FingerprintSHA256(signer.PublicKey())
}

func sftpSettings(p int, fingerprint, passEnv string) map[string]any {
	return map[string]any{"host": "127.0.0.1", "port": p, "user": "edi", "password": map[string]string{"env": passEnv},
		"hostKeyFingerprint": fingerprint, "dir": "/"}
}

func TestSFTP(t *testing.T) {
	p, fp := startSFTP(t)
	ctx := context.Background()
	res, err := tester().Run(ctx, Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(p, fp, "PW")), Write: true})
	if err != nil || !res.OK || steps(res) != "dns:ok tcp:ok ssh-host-key:ok authentication:ok list:ok write:ok" {
		t.Fatalf("%s, %v", steps(res), err)
	}
	if res.Steps[2].HostKeyFingerprint != fp || res.Steps[4].FileCount == nil || *res.Steps[4].FileCount != 0 {
		t.Fatalf("details %+v", res.Steps)
	}
	res, _ = tester().Run(ctx, Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(p, "SHA256:"+strings.Repeat("A", 43), "PW"))})
	if res.OK || steps(res) != "dns:ok tcp:ok ssh-host-key:HOST_KEY_MISMATCH" || res.Steps[2].HostKeyFingerprint != fp {
		t.Fatalf("wrong key: %s", steps(res))
	}
	t.Setenv("WRONG_PW", "nope")
	wrong := &Tester{Getenv: func(k string) string { return map[string]string{"WRONG_PW": "nope"}[k] }, Timeout: 5 * time.Second,
		AllowedDirs: []string{os.TempDir()}, AllowedEnvs: testEnvs}
	res, _ = wrong.Run(ctx, Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(p, fp, "WRONG_PW"))})
	if steps(res) != "dns:ok tcp:ok ssh-host-key:ok authentication:AUTHENTICATION_FAILED" {
		t.Fatalf("wrong password: %s", steps(res))
	}
	res, _ = tester().Run(ctx, Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(p, fp, "UNSET"))})
	if steps(res) != "authentication:SECRET_UNAVAILABLE" {
		t.Fatalf("missing secret: %s", steps(res))
	}
	closed := listen(t)
	cp := port(closed)
	_ = closed.Close()
	res, _ = tester().Run(ctx, Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(cp, fp, "PW"))})
	if steps(res) != "dns:ok tcp:CONNECT_FAILED" {
		t.Fatalf("closed port: %s", steps(res))
	}
}

func TestLocalFolder(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "a.csv"), []byte("x"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "b.csv"), []byte("x"), 0o600)
	res, err := tester().Run(t.Context(), Request{Kind: "local-folder", Settings: settings(t, map[string]string{"dir": dir}), Write: true})
	if err != nil || steps(res) != "list:ok write:ok" || *res.Steps[0].FileCount != 2 {
		t.Fatalf("%s, %v", steps(res), err)
	}
	if left, _ := os.ReadDir(dir); len(left) != 2 {
		t.Fatalf("the test file was left: %v", left)
	}
	res, _ = tester().Run(t.Context(), Request{Kind: "local-folder", Settings: settings(t, map[string]string{"dir": dir + "/missing"})})
	if steps(res) != "list:FOLDER_MISSING" {
		t.Fatalf("missing: %s", steps(res))
	}
	if _, err := tester().Run(t.Context(), Request{Kind: "local-folder", Settings: settings(t, map[string]string{"dir": "relative"})}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("relative dir: %v", err)
	}
}

// pki makes a CA and a certificate for 127.0.0.1, and writes the CA as a PEM file.
func pki(t *testing.T, notAfter time.Time) (*tls.Config, string) {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "127.0.0.1"},
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter,
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ca := filepath.Join(t.TempDir(), "ca.pem")
	_ = os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600)
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12}, ca
}

type ftpDriver struct{ tls *tls.Config }

func (d ftpDriver) GetSettings() (*ftpserver.Settings, error) {
	return &ftpserver.Settings{ListenAddr: "127.0.0.1:0", TLSRequired: ftpserver.MandatoryEncryption}, nil
}
func (ftpDriver) ClientConnected(ftpserver.ClientContext) (string, error) { return "test", nil }
func (ftpDriver) ClientDisconnected(ftpserver.ClientContext)              {}
func (d ftpDriver) GetTLSConfig() (*tls.Config, error)                    { return d.tls, nil }
func (ftpDriver) AuthUser(_ ftpserver.ClientContext, user, pass string) (ftpserver.ClientDriver, error) {
	if user == "edi" && pass == password {
		fs := afero.NewMemMapFs()
		_ = afero.WriteFile(fs, "/one.edi", []byte("x"), 0o600)
		return fs, nil
	}
	return nil, errors.New("denied")
}

func startFTPS(t *testing.T) (int, string) {
	t.Helper()
	cfg, ca := pki(t, time.Now().Add(40*24*time.Hour))
	srv := ftpserver.NewFtpServer(ftpDriver{tls: cfg})
	if err := srv.Listen(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve() }()
	t.Cleanup(func() { _ = srv.Stop() })
	_, ps, _ := net.SplitHostPort(srv.Addr())
	p, _ := strconv.Atoi(ps)
	return p, ca
}

func TestFTPS(t *testing.T) {
	p, ca := startFTPS(t)
	res, err := tester().Run(t.Context(), Request{Kind: "ftp-remote", Write: true, Settings: settings(t, map[string]any{
		"host": "127.0.0.1", "port": p, "user": "edi", "password": map[string]string{"env": "PW"}, "caFile": ca, "dir": "/"})})
	if err != nil || steps(res) != "dns:ok tcp:ok tls:ok authentication:ok list:ok write:ok" {
		t.Fatalf("%s, %v", steps(res), err)
	}
	if *res.Steps[2].DaysLeft < 39 || *res.Steps[4].FileCount != 1 {
		t.Fatalf("details %+v", res.Steps)
	}
}

func TestWebhookChecksTheCertificateWithoutPosting(t *testing.T) {
	posted := false
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { posted = true }))
	defer srv.Close()
	res, err := tester().Run(t.Context(), Request{Kind: "http-webhook", Settings: settings(t, map[string]string{"url": srv.URL + "/hook"})})
	if err != nil || steps(res) != "dns:ok tcp:ok tls:TLS_UNTRUSTED" || posted {
		t.Fatalf("%s, %v, posted %v", steps(res), err, posted) // httptest's certificate is not in the system roots
	}
	// The settings of the configuration, whose secret is named: accepted, and never opened, as
	// nothing is signed (#647).
	full := map[string]any{"url": srv.URL + "/hook", "secret": map[string]string{"stored": "secret"}, "allowHttp": false, "timeout": "10s"}
	res, err = tester().Run(t.Context(), Request{Kind: "http-webhook", Settings: settings(t, full), EndpointID: "12"})
	if err != nil || steps(res) != "dns:ok tcp:ok tls:TLS_UNTRUSTED" || posted {
		t.Fatalf("with its secret named: %s, %v, posted %v", steps(res), err, posted)
	}
}

func startIMAP(t *testing.T) (int, string) {
	t.Helper()
	cfg, ca := pki(t, time.Now().Add(90*24*time.Hour))
	user := imapmemserver.NewUser("edi", password)
	_ = user.Create("INBOX", nil)
	mem := imapmemserver.New()
	mem.AddUser(user)
	srv := imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		},
		Caps: imap.CapSet{imap.CapIMAP4rev1: {}},
	})
	ln := tls.NewListener(listen(t), cfg)
	go func() { _ = srv.Serve(ln) }()
	return port(ln), ca
}

func TestMailbox(t *testing.T) {
	p, ca := startIMAP(t)
	base := map[string]any{"host": "127.0.0.1", "port": p, "user": "edi", "caFile": ca}
	base["password"] = map[string]string{"env": "PW"}
	res, err := tester().Run(t.Context(), Request{Kind: "mailbox", Settings: settings(t, base)})
	if err != nil || steps(res) != "dns:ok tcp:ok tls:ok authentication:ok list:ok" || *res.Steps[4].FileCount != 0 {
		t.Fatalf("%s, %v", steps(res), err)
	}
	wrong := &Tester{Getenv: func(string) string { return "nope" }, Timeout: 5 * time.Second, AllowedDirs: []string{os.TempDir()}, AllowedEnvs: testEnvs}
	res, _ = wrong.Run(t.Context(), Request{Kind: "mailbox", Settings: settings(t, base)})
	if steps(res) != "dns:ok tcp:ok tls:ok authentication:AUTHENTICATION_FAILED" {
		t.Fatalf("wrong password: %s", steps(res))
	}
}

// A server whose greeting never ends says what it is, rather than that the credentials or the port
// are wrong.
func TestAnAnswerWithoutAnEndHasItsOwnCode(t *testing.T) {
	for kind, line := range map[string]string{"ftp-remote": "220-hello\r\n", "mailbox": "* OK hello\r\n"} {
		t.Run(kind, func(t *testing.T) {
			ln := listen(t)
			go func() {
				for {
					conn, err := ln.Accept()
					if err != nil {
						return
					}
					go func() {
						defer func() { _ = conn.Close() }()
						for err := error(nil); err == nil; {
							_, err = io.WriteString(conn, strings.Repeat(line, 1000))
						}
					}()
				}
			}()
			res, err := tester().Run(t.Context(), Request{Kind: kind, Settings: settings(t, map[string]any{"host": "127.0.0.1",
				"port": port(ln), "user": "edi", "password": map[string]string{"env": "PW"}, "tls": "none"})})
			if err != nil || steps(res) != "dns:ok tcp:ok authentication:ANSWER_TOO_LONG" {
				t.Fatalf("%s, %v", steps(res), err)
			}
			if res.Steps[2].Message == "" {
				t.Fatal("the code has no message")
			}
		})
	}
}

func TestHandler(t *testing.T) {
	h := &Handler{Tester: tester(), Secret: []byte("service-secret")}
	call := func(auth, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/endpoints/test", strings.NewReader(body))
		if auth != "" {
			r.Header.Set("Authorization", "Bearer "+auth)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	dir := t.TempDir()
	good := `{"kind":"local-folder","settings":{"dir":"` + dir + `"}}`
	if w := call("", good); w.Code != http.StatusUnauthorized {
		t.Fatalf("no secret: %d", w.Code)
	}
	if w := call("wrong", good); w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong secret: %d", w.Code)
	}
	if w := call("service-secret", `{"kind":"as2","settings":{}}`); w.Code != http.StatusBadRequest {
		t.Fatalf("as2: %d", w.Code)
	}
	w := call("service-secret", good)
	var res Result
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &res) != nil || !res.OK {
		t.Fatalf("good: %d %s", w.Code, w.Body)
	}
	p, fp := startSFTP(t)
	body, _ := json.Marshal(Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(p, fp, "PW"))})
	if w := call("service-secret", string(body)); w.Code != http.StatusOK || strings.Contains(w.Body.String(), password) ||
		strings.Contains(w.Body.String(), "service-secret") {
		t.Fatalf("answer %d %s", w.Code, w.Body)
	}
	if w := (&Handler{Tester: tester()}).serve(good); w.Code != http.StatusUnauthorized {
		t.Fatalf("no configured secret: %d", w.Code)
	}
}

func (h *Handler) serve(body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/v1/endpoints/test", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer ")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// With the destination guard on, as in cmd/connectors, a test aimed at the internal
// network is refused at the tcp step, and no connection is made.
func TestTheDestinationGuardRefusesInternalAddresses(t *testing.T) {
	l := listen(t)
	var accepted atomic.Int32
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			_ = c.Close()
		}
	}()
	egress.SetDefault(egress.Policy{})
	t.Cleanup(egress.Reset)
	for _, u := range []string{"http://127.0.0.1:" + strconv.Itoa(port(l)) + "/", "http://169.254.169.254/latest/meta-data/"} {
		res, err := tester().Run(t.Context(), Request{Kind: "http-webhook", Settings: settings(t, map[string]string{"url": u})})
		if err != nil || res.OK || !strings.HasSuffix(steps(res), "tcp:DESTINATION_FORBIDDEN") {
			t.Fatalf("%s: %s, %v", u, steps(res), err)
		}
	}
	if n := accepted.Load(); n != 0 {
		t.Fatalf("%d connections reached the listener", n)
	}
}

// Every file or folder a request names must lie, symbolic links resolved, in an allowed
// folder; anything else is a bad request, the same whether it exists or not.
func TestPathsOutsideTheAllowedFoldersAreRefused(t *testing.T) {
	allowed, elsewhere := t.TempDir(), t.TempDir()
	inside := filepath.Join(allowed, "password")
	outside := filepath.Join(elsewhere, "password")
	for _, f := range []string{inside, outside} {
		if err := os.WriteFile(f, []byte("PW"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(elsewhere, filepath.Join(allowed, "link-out")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(inside, filepath.Join(allowed, "link-in")); err != nil {
		t.Fatal(err)
	}
	tt := &Tester{Getenv: env, Timeout: 2 * time.Second, AllowedDirs: []string{allowed}}

	folder := func(dir string) error {
		_, err := tt.Run(t.Context(), Request{Kind: "local-folder", Settings: settings(t, map[string]string{"dir": dir})})
		return err
	}
	for _, dir := range []string{elsewhere, filepath.Join(allowed, "link-out"), allowed + "/../" + filepath.Base(elsewhere),
		"/etc", filepath.Join(elsewhere, "missing"), "/nonexistent/dir"} {
		if err := folder(dir); !errors.Is(err, ErrBadRequest) || !strings.Contains(err.Error(), "allowed for connection tests") {
			t.Errorf("folder %s: %v, want a refusal", dir, err)
		}
	}
	if err := folder(allowed); err != nil {
		t.Errorf("the allowed folder itself: %v", err)
	}
	res, err := tt.Run(t.Context(), Request{Kind: "local-folder", Settings: settings(t, map[string]string{"dir": filepath.Join(allowed, "missing")})})
	if err != nil || steps(res) != "list:FOLDER_MISSING" {
		t.Errorf("a missing folder inside an allowed one: %s, %v", steps(res), err)
	}

	ftp := func(password map[string]string, caFile string) error {
		_, err := tt.Run(t.Context(), Request{Kind: "ftp-remote", Settings: settings(t, map[string]any{
			"host": "127.0.0.1", "port": 1, "user": "u", "password": password, "tls": "explicit", "caFile": caFile})})
		return err
	}
	for name, err := range map[string]error{
		"secret file elsewhere":    ftp(map[string]string{"file": outside}, ""),
		"secret through a link":    ftp(map[string]string{"file": filepath.Join(allowed, "link-out", "password")}, ""),
		"relative secret file":     ftp(map[string]string{"file": "password"}, ""),
		"system file as CA bundle": ftp(map[string]string{"file": inside}, "/etc/passwd"),
	} {
		if !errors.Is(err, ErrBadRequest) {
			t.Errorf("%s: %v, want a refusal", name, err)
		}
	}
	if err := ftp(map[string]string{"file": filepath.Join(allowed, "link-in")}, ""); err != nil {
		t.Errorf("a link inside the allowed folder to a file in it: %v", err)
	}

	sftp := func(knownHosts string) error {
		_, err := tt.Run(t.Context(), Request{Kind: "sftp-remote", Settings: settings(t, map[string]any{
			"host": "127.0.0.1", "port": 1, "user": "u", "password": map[string]string{"file": inside}, "knownHostsFile": knownHosts})})
		return err
	}
	if err := sftp("/etc/ssh/ssh_known_hosts"); !errors.Is(err, ErrBadRequest) {
		t.Errorf("known hosts elsewhere: %v", err)
	}

	if _, err := (&Tester{Getenv: env}).Run(t.Context(), Request{Kind: "local-folder",
		Settings: settings(t, map[string]string{"dir": allowed})}); !errors.Is(err, ErrBadRequest) {
		t.Errorf("by default only /run/secrets is allowed: %v", err)
	}
}

// A secret by environment variable is read only if the configuration's endpoints use that
// variable or it has an allowed prefix, and never if it is one of the service's own: a
// test request cannot send the database URL or the service secret to a server it names.
// A refused variable is never read, and the refusal is the same whether it is set or not.
func TestEnvironmentSecretsAreLimited(t *testing.T) {
	var read []string
	getenv := func(name string) string {
		read = append(read, name)
		if name == "UNSET_VARIABLE" {
			return ""
		}
		return "value-of-" + name
	}
	tt := &Tester{Getenv: getenv, Timeout: 2 * time.Second, AllowedEnvs: []string{"PW", "LIBREDI_DATABASE_URL"},
		AllowedEnvPrefixes: []string{"LIBREDI_ENDPOINT_", "PG"}}
	ftp := func(name string) error {
		_, err := tt.Run(t.Context(), Request{Kind: "ftp-remote", Settings: settings(t, map[string]any{
			"host": "127.0.0.1", "port": 1, "user": "u", "password": map[string]string{"env": name}, "tls": "none"})})
		return err
	}
	var refusals []string
	for _, name := range []string{"LIBREDI_DATABASE_URL", "DATABASE_URL", "CONNECTORS_API_SECRET",
		"CONNECTORS_API_SECRET_FILE", "PGPASSWORD", "HOME", "UNSET_VARIABLE"} {
		err := ftp(name)
		if !errors.Is(err, ErrBadRequest) || !strings.Contains(err.Error(), "environment variable") {
			t.Errorf("%s: %v, want a refusal", name, err)
			continue
		}
		refusals = append(refusals, err.Error())
	}
	for _, r := range refusals[1:] {
		if r != refusals[0] {
			t.Errorf("refusals differ: %q and %q", r, refusals[0])
		}
	}
	if len(read) != 0 {
		t.Fatalf("refused variables were read: %v", read)
	}
	for _, name := range []string{"PW", "LIBREDI_ENDPOINT_ACME_PASSWORD"} {
		if err := ftp(name); err != nil {
			t.Errorf("%s: %v, want the test to run", name, err)
		}
	}

	sftp := map[string]any{"host": "127.0.0.1", "port": 1, "user": "u", "hostKeyFingerprint": "SHA256:" + strings.Repeat("A", 43),
		"privateKey": map[string]string{"env": "CONNECTORS_API_SECRET"}}
	if _, err := tt.Run(t.Context(), Request{Kind: "sftp-remote", Settings: settings(t, sftp)}); !errors.Is(err, ErrBadRequest) {
		t.Errorf("sftp private key from the service secret: %v", err)
	}
	mailbox := map[string]any{"host": "127.0.0.1", "port": 1, "user": "u", "password": map[string]string{"env": "PGPASSWORD"}}
	if _, err := tt.Run(t.Context(), Request{Kind: "mailbox", Settings: settings(t, mailbox)}); !errors.Is(err, ErrBadRequest) {
		t.Errorf("mailbox password from PGPASSWORD: %v", err)
	}
	if _, err := (&Tester{Getenv: getenv}).Run(t.Context(), Request{Kind: "ftp-remote", Settings: settings(t, map[string]any{
		"host": "127.0.0.1", "port": 1, "user": "u", "password": map[string]string{"env": "PW"}, "tls": "none"})}); !errors.Is(err, ErrBadRequest) {
		t.Errorf("without a configuration, no variable is allowed: %v", err)
	}
}

// #159: in shadow mode, a test reaches no server, whatever the kind, and writes nothing into a
// folder, whose files it may still count.
func TestShadowModeReachesNothing(t *testing.T) {
	ln := listen(t)
	var connected atomic.Int64
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			connected.Add(1)
			_ = conn.Close()
		}
	}()
	shadow := tester()
	shadow.Shadow = true
	host := map[string]any{"host": "127.0.0.1", "port": port(ln), "user": "u", "password": map[string]string{"env": "PW"}}
	for kind, s := range map[string]any{
		"sftp-remote":  sftpSettings(port(ln), "SHA256:"+strings.Repeat("A", 43), "PW"),
		"ftp-remote":   host,
		"mailbox":      host,
		"http-webhook": map[string]any{"url": "http://" + ln.Addr().String() + "/hook"},
	} {
		for name, tester := range map[string]*Tester{"shadow": shadow, "normal": tester()} {
			before := connected.Load()
			r, err := tester.Run(t.Context(), Request{Kind: kind, Settings: settings(t, s), Write: true})
			if err != nil {
				t.Fatalf("%s, %s: %v", kind, name, err)
			}
			if name == "normal" { // what the shadow mode stops is really tried without it
				deadline := time.Now().Add(5 * time.Second)
				for connected.Load() == before {
					if time.Now().After(deadline) {
						t.Fatalf("%s: a normal test connects to nothing: %s", kind, steps(r))
					}
					time.Sleep(time.Millisecond)
				}
				time.Sleep(20 * time.Millisecond) // its other connections, before the next count
				continue
			}
			if r.OK || len(r.Steps) != 1 || r.Steps[0].Code != "SHADOW_MODE" || connected.Load() != before {
				t.Errorf("%s: %s, %d connections", kind, steps(r), connected.Load()-before)
			}
		}
	}
	dir := t.TempDir()
	r, err := shadow.Run(t.Context(), Request{Kind: "local-folder", Settings: settings(t, map[string]any{"dir": dir}), Write: true})
	if err != nil || r.OK || len(r.Steps) != 2 || !r.Steps[0].OK || r.Steps[1].Code != "SHADOW_MODE" {
		t.Errorf("local-folder: %s, %v", steps(r), err)
	}
}
