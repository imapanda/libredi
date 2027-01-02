package conntest

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/service"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// fakeOpener stores one secret, the SFTP password of endpoint 12, and records its calls.
type fakeOpener struct {
	mu    sync.Mutex
	calls []string
}

type notStored struct{}

func (notStored) Error() string     { return "no secret is stored for field x of endpoint 12" }
func (notStored) ErrorCode() string { return "NOT_STORED" }

func (f *fakeOpener) Open(_ context.Context, endpointID, field string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, endpointID+"/"+field)
	if endpointID == "12" && field == "password" {
		return []byte(password), nil
	}
	return nil, notStored{}
}

// A mailbox with oauth2 is refused, and no secret is opened for it: neither the mailbox's nor the client's.
func TestMailboxWithOAuth2IsNotTested(t *testing.T) {
	for name, stored := range map[string]string{"the client's secret": "clientSecret", "a password beside it": "password"} {
		opener := &fakeOpener{}
		tt := storedTester(opener, map[string]Destination{"12": imapDestination(email.Server{Host: "127.0.0.1", User: "u"})})
		config := map[string]any{"host": "127.0.0.1", "user": "u", "oauth2": map[string]any{
			"tokenUrl": "https://tokens.libredi.test/", "clientId": "c", "clientSecret": map[string]string{"stored": stored}}}
		if stored == "password" {
			config["password"] = map[string]string{"stored": stored}
		}
		res, err := tt.Run(t.Context(), Request{Kind: "mailbox", EndpointID: "12", Settings: settings(t, config)})
		if !errors.Is(err, ErrBadRequest) || len(res.Steps) != 0 || len(opener.calls) != 0 {
			t.Errorf("%s: %s, %v, opened %v; want a refusal, and nothing opened", name, steps(res), err, opener.calls)
		}
	}
}

func storedTester(op Opener, endpoints map[string]Destination) *Tester {
	t := tester()
	t.Opener, t.Endpoints = op, endpoints
	return t
}

// sftpDest is the destination the connectors' configuration gives the SFTP endpoint of
// storedSFTPSettings: same host, port, user and pinned host key.
func sftpDest(p int, fp, host string) Destination {
	return sftpDestination(remote.SFTPConfig{Host: host, Port: p, User: "edi", HostKeyFingerprint: fp})
}

func storedSFTPSettings(p int, fp, host string) map[string]any {
	s := sftpSettings(p, fp, "PW")
	s["password"] = map[string]string{"stored": "password"}
	s["host"] = host
	return s
}

func TestAStoredSecretIsOpenedForTheEndpointAndSentToItsDestination(t *testing.T) {
	p, fp := startSFTP(t)
	op := &fakeOpener{}
	tt := storedTester(op, map[string]Destination{"12": sftpDest(p, fp, "127.0.0.1")})
	// Not even the environment variable PW is needed: the password is the stored one.
	tt.Getenv = func(string) string { return "" }
	res, err := tt.Run(t.Context(), Request{Kind: "sftp-remote", EndpointID: "12", Settings: settings(t, storedSFTPSettings(p, fp, "127.0.0.1"))})
	if err != nil || steps(res) != "dns:ok tcp:ok ssh-host-key:ok authentication:ok list:ok" {
		t.Fatalf("%s, %v", steps(res), err)
	}
	if !slices.Equal(op.calls, []string{"12/password"}) {
		t.Errorf("calls = %v", op.calls)
	}
	// The host name is compared as the connection will use it: case and a final dot ignored.
	tt.Endpoints["12"] = sftpDest(p, fp, "LOCALHOST.")
	if res, err := tt.Run(t.Context(), Request{Kind: "sftp-remote", EndpointID: "12", Settings: settings(t, storedSFTPSettings(p, fp, "localhost"))}); err != nil || !res.OK {
		t.Errorf("the same host in another spelling: %s, %v", steps(res), err)
	}
}

func TestAStoredSecretIsRefusedWhereTheConfigurationDoesNotSendIt(t *testing.T) {
	p, fp := startSFTP(t)
	good := map[string]Destination{"12": sftpDest(p, fp, "127.0.0.1")}
	req := func(id string, s map[string]any) Request {
		return Request{Kind: "sftp-remote", EndpointID: id, Settings: settings(t, s)}
	}
	own := storedSFTPSettings(p, fp, "127.0.0.1")
	otherPort := storedSFTPSettings(p+1, fp, "127.0.0.1")
	otherHost := storedSFTPSettings(p, fp, "localhost")
	otherUser := storedSFTPSettings(p, fp, "127.0.0.1")
	otherUser["user"] = "another"
	otherKey := storedSFTPSettings(p, fp, "127.0.0.1")
	otherKey["hostKeyFingerprint"] = "SHA256:" + strings.Repeat("A", 43)
	knownHosts := storedSFTPSettings(p, fp, "127.0.0.1")
	delete(knownHosts, "hostKeyFingerprint")
	knownHosts["knownHostsFile"] = "/run/secrets/known_hosts"
	// The Kelvin sign folds to "k" in Unicode, not in DNS.
	kelvin := map[string]Destination{"12": sftpDest(p, fp, "s\u212Ay.example")}
	cases := map[string]struct {
		tester *Tester
		req    Request
	}{
		"no opener":          {storedTester(nil, good), req("12", own)},
		"no endpoint id":     {storedTester(&fakeOpener{}, good), req("", own)},
		"leading zero":       {storedTester(&fakeOpener{}, good), req("012", own)},
		"not digits":         {storedTester(&fakeOpener{}, good), req("12; drop", own)},
		"too long":           {storedTester(&fakeOpener{}, good), req("12345678901234567890", own)},
		"unknown endpoint":   {storedTester(&fakeOpener{}, good), req("13", own)},
		"no configured ids":  {storedTester(&fakeOpener{}, nil), req("12", own)},
		"another port":       {storedTester(&fakeOpener{}, good), req("12", otherPort)},
		"another host":       {storedTester(&fakeOpener{}, good), req("12", otherHost)},
		"another user":       {storedTester(&fakeOpener{}, good), req("12", otherUser)},
		"another host key":   {storedTester(&fakeOpener{}, good), req("12", otherKey)},
		"a known hosts file": {storedTester(&fakeOpener{}, good), req("12", knownHosts)},
		"a non-ASCII host":   {storedTester(&fakeOpener{}, kelvin), req("12", storedSFTPSettings(p, fp, "sky.example"))},
		"ftp without TLS": {storedTester(&fakeOpener{}, map[string]Destination{"12": ftpDestination(remote.FTPConfig{Host: "127.0.0.1", Port: 21, User: "u"})}),
			Request{Kind: "ftp-remote", EndpointID: "12", Settings: settings(t, map[string]any{"host": "127.0.0.1", "port": 21, "user": "u", "password": map[string]string{"stored": "password"}, "tls": "none"})}},
		"ftp, another CA": {storedTester(&fakeOpener{}, map[string]Destination{"12": ftpDestination(remote.FTPConfig{Host: "127.0.0.1", Port: 21, User: "u"})}),
			Request{Kind: "ftp-remote", EndpointID: "12", Settings: settings(t, map[string]any{"host": "127.0.0.1", "port": 21, "user": "u", "password": map[string]string{"stored": "password"}, "caFile": "/run/secrets/ca.pem"})}},
		"another kind":       {storedTester(&fakeOpener{}, map[string]Destination{"12": {Kind: "ftp", Host: "127.0.0.1", Port: p}}), req("12", own)},
		"a webhook endpoint": {storedTester(&fakeOpener{}, map[string]Destination{"12": {Kind: "webhook", Scheme: "https", Host: "127.0.0.1", Port: p}}), req("12", own)},
		"mailbox, another port": {storedTester(&fakeOpener{}, map[string]Destination{"12": imapDestination(email.Server{Host: "127.0.0.1", User: "u"})}),
			Request{Kind: "mailbox", EndpointID: "12", Settings: settings(t, map[string]any{"host": "127.0.0.1", "port": 143, "user": "u", "password": map[string]string{"stored": "password"}})}},
		"ftp, another port": {storedTester(&fakeOpener{}, map[string]Destination{"12": ftpDestination(remote.FTPConfig{Host: "127.0.0.1", Port: 21, User: "u", TLS: "none"})}),
			Request{Kind: "ftp-remote", EndpointID: "12", Settings: settings(t, map[string]any{"host": "127.0.0.1", "port": 2121, "user": "u", "password": map[string]string{"stored": "password"}, "tls": "none"})}},
	}
	var messages []string
	for name, c := range cases {
		res, err := c.tester.Run(t.Context(), c.req)
		if !errors.Is(err, ErrBadRequest) || len(res.Steps) != 0 {
			t.Errorf("%s: %s, %v", name, steps(res), err)
			continue
		}
		messages = append(messages, err.Error())
		if op, ok := c.tester.Opener.(*fakeOpener); ok && len(op.calls) != 0 {
			t.Errorf("%s: the secret was opened (%v)", name, op.calls)
		}
	}
	for _, m := range messages[1:] {
		if m != messages[0] || strings.Contains(m, "127.0.0.1") {
			t.Errorf("the refusals differ or say too much: %q and %q", m, messages[0])
		}
	}
}

func TestAStoredSecretThatCannotBeOpenedIsSecretUnavailable(t *testing.T) {
	p, fp := startSFTP(t)
	op := &fakeOpener{}
	tt := storedTester(op, map[string]Destination{"12": sftpDest(p, fp, "127.0.0.1")})
	s := storedSFTPSettings(p, fp, "127.0.0.1")
	s["password"] = map[string]string{"stored": "other"}
	res, err := tt.Run(t.Context(), Request{Kind: "sftp-remote", EndpointID: "12", Settings: settings(t, s)})
	if err != nil || res.OK || steps(res) != "authentication:SECRET_UNAVAILABLE" {
		t.Fatalf("%s, %v", steps(res), err)
	}
	if res.Steps[0].Message != messages["SECRET_UNAVAILABLE"] || strings.Contains(res.Steps[0].Message, "NOT_STORED") {
		t.Errorf("message = %q", res.Steps[0].Message)
	}
	// The mailbox goes the same way.
	tt.Endpoints["12"] = imapDestination(email.Server{Host: "127.0.0.1", User: "u"})
	res, err = tt.Run(t.Context(), Request{Kind: "mailbox", EndpointID: "12", Settings: settings(t, map[string]any{
		"host": "127.0.0.1", "user": "u", "password": map[string]string{"stored": "nope"}})})
	if err != nil || steps(res) != "authentication:SECRET_UNAVAILABLE" {
		t.Errorf("mailbox: %s, %v", steps(res), err)
	}
}

func TestOtherSecretsNeedNoStore(t *testing.T) {
	p, fp := startSFTP(t)
	op := &fakeOpener{}
	tt := storedTester(op, nil)
	res, err := tt.Run(t.Context(), Request{Kind: "sftp-remote", Settings: settings(t, sftpSettings(p, fp, "PW"))})
	if err != nil || !res.OK || len(op.calls) != 0 {
		t.Fatalf("%s, %v, %v", steps(res), err, op.calls)
	}
}

func TestHandlerPassesTheEndpointID(t *testing.T) {
	p, fp := startSFTP(t)
	tt := storedTester(&fakeOpener{}, map[string]Destination{"12": sftpDest(p, fp, "127.0.0.1")})
	h := &Handler{Tester: tt, Secret: []byte("service-secret")}
	call := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/endpoints/test", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer service-secret")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	body := string(settings(t, map[string]any{"kind": "sftp-remote", "endpointId": "12", "settings": storedSFTPSettings(p, fp, "127.0.0.1")}))
	w := call(body)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"ok":true`) || strings.Contains(w.Body.String(), password) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	w = call(strings.Replace(body, `"endpointId":"12"`, `"endpointId":"13"`, 1))
	if w.Code != http.StatusBadRequest || strings.Contains(w.Body.String(), "stored") || strings.Contains(w.Body.String(), "127.0.0.1") {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

func TestDestinationsFromTheConfiguration(t *testing.T) {
	cfg := &service.Config{Endpoints: []service.Endpoint{
		{ID: "1", Name: "a", Kind: "sftp", SFTP: &remote.SFTPConfig{Host: "sftp.example"}},
		{ID: "2", Name: "b", Kind: "sftp", SFTP: &remote.SFTPConfig{Host: "sftp.example", Port: 2222}},
		{ID: "3", Name: "c", Kind: "ftp", FTP: &remote.FTPConfig{Host: "ftp.example"}},
		{ID: "4", Name: "d", Kind: "ftp", FTP: &remote.FTPConfig{Host: "ftp.example", TLS: remote.FTPImplicitTLS}},
		{ID: "5", Name: "e", Kind: "imap", IMAP: &email.IMAPConfig{Server: email.Server{Host: "imap.example"}}},
		{ID: "6", Name: "f", Kind: "imap", IMAP: &email.IMAPConfig{Server: email.Server{Host: "imap.example", TLS: email.TLSStartTLS}}},
		{ID: "7", Name: "g", Kind: "webhook", Webhook: &webhook.Config{URL: "https://erp.example/hook"}},
		{ID: "8", Name: "h", Kind: "webhook", Webhook: &webhook.Config{URL: "http://erp.example:8080/hook"}},
		{Name: "no-id", Kind: "folder", Folder: &dropfolder.Config{Dir: "/x"}},
		{ID: "9", Name: "i", Kind: "folder", Folder: &dropfolder.Config{Dir: "/x"}},
	}}
	want := map[string]Destination{
		"1": {Kind: "sftp", Host: "sftp.example", Port: 22, Security: "ssh", HostKey: "\n\n"},
		"2": {Kind: "sftp", Host: "sftp.example", Port: 2222, Security: "ssh", HostKey: "\n\n"},
		"3": {Kind: "ftp", Host: "ftp.example", Port: 21, Security: "explicit"},
		"4": {Kind: "ftp", Host: "ftp.example", Port: 990, Security: "implicit"},
		"5": {Kind: "imap", Host: "imap.example", Port: 993, Security: "implicit"},
		"6": {Kind: "imap", Host: "imap.example", Port: 143, Security: "starttls"},
		"7": {Kind: "webhook", Scheme: "https", Host: "erp.example", Port: 443, Path: "/hook"},
		"8": {Kind: "webhook", Scheme: "http", Host: "erp.example", Port: 8080, Path: "/hook"},
	}
	got := DestinationsFrom(cfg)
	if len(got) != len(want) {
		t.Errorf("got %v", got)
	}
	for id, d := range want {
		if got[id] != d {
			t.Errorf("endpoint %s: %+v, want %+v", id, got[id], d)
		}
	}
	// A webhook is the same destination only with the same scheme.
	if want["7"].same(want["8"]) || !want["7"].same(Destination{Kind: "webhook", Scheme: "https", Host: "ERP.example", Port: 443, Path: "/hook"}) {
		t.Error("webhook destinations")
	}
}

// The configuration holds the endpoints of every environment: a test of an endpoint made in
// one environment must not send another endpoint's secret anywhere but where that endpoint
// connects, with its user and its protection.
func TestAVariableOfAnEndpointGoesOnlyWhereThatEndpointConnects(t *testing.T) {
	p, fp := startSFTP(t)
	retail := func(id, host, variable string) service.Endpoint {
		return service.Endpoint{ID: id, Name: "retail-" + id, Kind: "sftp", SFTP: &remote.SFTPConfig{
			Host: host, Port: p, User: "edi", Password: secret.Ref{Env: variable}, HostKeyFingerprint: fp,
		}}
	}
	cfg := &service.Config{
		Endpoints: []service.Endpoint{
			retail("12", "127.0.0.1", "RETAIL_PW"),
			// Another endpoint, such as the same partner in another environment, that connects
			// elsewhere with the same variable, and one that connects where 12 does with its own.
			retail("14", "localhost", "RETAIL_PW"),
			retail("13", "127.0.0.1", "RETAIL_TEST_PW"),
			// A webhook's secret is the webhook's: never a password of a connection test.
			{ID: "15", Name: "hook", Kind: "webhook", Webhook: &webhook.Config{
				URL: "https://hooks.example/edi", Secret: secret.Ref{Env: "HOOK_SECRET"}}},
		},
		// A prefix that covers the variable does not open it: it names an endpoint.
		ConnectionTest: &service.ConnectionTestConfig{AllowedEnvPrefixes: []string{"RETAIL_", "HOOK_", "LIBREDI_ENDPOINT_"}},
	}
	read := 0
	tt := tester()
	tt.AllowedEnvs = nil
	tt.Getenv = func(name string) string {
		read++
		return map[string]string{"RETAIL_PW": password, "RETAIL_TEST_PW": password, "HOOK_SECRET": password,
			"LIBREDI_ENDPOINT_NEW_PW": password}[name]
	}
	tt.Configure(cfg)
	request := func(id, name string, change func(map[string]any)) Request {
		s := sftpSettings(p, fp, name)
		if change != nil {
			change(s)
		}
		return Request{Kind: "sftp-remote", Settings: settings(t, s), EndpointID: id}
	}

	// The endpoint's own test, where it connects, as it connects: the test runs, with the secret.
	for id, variable := range map[string]string{"12": "RETAIL_PW", "13": "RETAIL_TEST_PW"} {
		res, err := tt.Run(t.Context(), request(id, variable, nil))
		if err != nil || !res.OK {
			t.Fatalf("endpoint %s, its own destination: %s, %v", id, steps(res), err)
		}
	}
	read = 0
	for name, req := range map[string]Request{
		"another port":     request("12", "RETAIL_PW", func(s map[string]any) { s["port"] = p + 1 }),
		"another host":     request("12", "RETAIL_PW", func(s map[string]any) { s["host"] = "localhost" }),
		"another user":     request("12", "RETAIL_PW", func(s map[string]any) { s["user"] = "someone" }),
		"another host key": request("12", "RETAIL_PW", func(s map[string]any) { s["hostKeyFingerprint"] = "SHA256:" + strings.Repeat("B", 43) }),
		"a host key file instead": request("12", "RETAIL_PW", func(s map[string]any) {
			delete(s, "hostKeyFingerprint")
			s["knownHostsFile"] = filepath.Join(os.TempDir(), "known_hosts")
		}),
		// The same destination, tested as another endpoint: its variable is not this one's.
		"another endpoint's test":    request("13", "RETAIL_PW", nil),
		"no endpoint":                request("", "RETAIL_PW", nil),
		"an endpoint not configured": request("99", "RETAIL_PW", nil),
		// The variable 12 and 14 share, tested as 14 at 12's destination: 14 connects elsewhere.
		"a shared variable, at the other endpoint's destination": request("14", "RETAIL_PW", nil),
		"a webhook's secret": request("15", "HOOK_SECRET", nil),
	} {
		_, err := tt.Run(t.Context(), req)
		if !errors.Is(err, ErrBadRequest) || !strings.Contains(err.Error(), "environment variable") {
			t.Errorf("%s: %v, want the refusal of a variable", name, err)
		}
	}
	if read != 0 {
		t.Fatalf("a variable was read %d times for a refused test", read)
	}
	// Another kind of endpoint, with the same variable: refused too.
	_, err := tt.Run(t.Context(), Request{Kind: "ftp-remote", EndpointID: "12", Settings: settings(t, map[string]any{
		"host": "127.0.0.1", "port": p, "user": "edi", "password": map[string]string{"env": "RETAIL_PW"}, "tls": "none"})})
	if !errors.Is(err, ErrBadRequest) {
		t.Errorf("an FTP test with the SFTP endpoint's variable: %v", err)
	}
	// A variable no endpoint names, opened by a prefix, for an endpoint not configured yet.
	if res, err := tt.Run(t.Context(), request("", "LIBREDI_ENDPOINT_NEW_PW", nil)); err != nil || !res.OK {
		t.Errorf("a variable of a new endpoint: %s, %v", steps(res), err)
	}
}

func TestAFileOfAnEndpointIsReadOnlyForItsOwnTest(t *testing.T) {
	p, fp := startSFTP(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "retail_pw")
	if err := os.WriteFile(file, []byte(password+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Other names of the same file, in the allowed folder: a link, and a hard link.
	link := filepath.Join(dir, "other_name")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	hard := filepath.Join(dir, "hard_link")
	if err := os.Link(file, hard); err != nil {
		t.Fatal(err)
	}
	cfg := &service.Config{
		Endpoints: []service.Endpoint{{ID: "12", Name: "retail", Kind: "sftp", SFTP: &remote.SFTPConfig{
			Host: "127.0.0.1", Port: p, User: "edi", Password: secret.Ref{File: file}, HostKeyFingerprint: fp,
		}}},
		ConnectionTest: &service.ConnectionTestConfig{AllowedDirs: []string{dir}},
	}
	tt := tester()
	tt.Configure(cfg)
	request := func(id, path string, change func(map[string]any)) Request {
		s := sftpSettings(p, fp, "")
		s["password"] = map[string]string{"file": path}
		if change != nil {
			change(s)
		}
		return Request{Kind: "sftp-remote", Settings: settings(t, s), EndpointID: id}
	}
	// The endpoint's own test reads it, under any of its names: the paths are allowed.
	for _, path := range []string{file, link, hard, dir + "//retail_pw"} {
		if res, err := tt.Run(t.Context(), request("12", path, nil)); err != nil || !res.OK {
			t.Fatalf("the endpoint's own test, %s: %s, %v", path, steps(res), err)
		}
	}
	for name, req := range map[string]Request{
		"another endpoint's test":          request("13", file, nil),
		"no endpoint":                      request("", file, nil),
		"another name of the file":         request("13", link, nil),
		"a hard link to the file":          request("13", hard, nil),
		"another spelling of the file":     request("13", dir+"//retail_pw", nil),
		"the endpoint, another host":       request("12", file, func(s map[string]any) { s["host"] = "localhost" }),
		"the endpoint, another name, host": request("12", link, func(s map[string]any) { s["host"] = "localhost" }),
	} {
		_, err := tt.Run(t.Context(), req)
		if !errors.Is(err, ErrBadRequest) || !strings.Contains(err.Error(), "not under a folder allowed") {
			t.Errorf("%s: %v, want the refusal of a file", name, err)
		}
	}
}

func TestTheSecretsOfTheServiceAreNeverATestsSecrets(t *testing.T) {
	p, fp := startSFTP(t)
	dir := t.TempDir()
	apiSecret := filepath.Join(dir, "api_secret")
	sweepKey := filepath.Join(dir, "sftpgo_api_key")
	for _, f := range []string{apiSecret, sweepKey} {
		if err := os.WriteFile(f, []byte(password), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Every secret the configuration names outside its endpoints is the service's own.
	cfg := &service.Config{
		Database: secret.Ref{Env: "LIBREDI_CONNECTORS_DB"},
		Intake: &service.IntakeConfig{URL: "http://api:3000/messages", Environment: "test",
			Token: secret.Ref{Env: "LIBREDI_CONNECTORS_API_TOKEN"}},
		SFTPGateway: &service.SFTPGatewayConfig{Username: "hook", Password: secret.Ref{Env: "LIBREDI_HOOK_PW"},
			Sweep: &service.SweepConfig{URL: "http://sftp-gateway:8080", APIKey: secret.Ref{File: sweepKey}}},
		// Prefixes and folders that cover them do not open them.
		ConnectionTest: &service.ConnectionTestConfig{AllowedDirs: []string{dir},
			AllowedEnvPrefixes: []string{"LIBREDI_"}},
	}
	read := 0
	tt := tester()
	tt.AllowedEnvs = nil
	tt.Getenv = func(name string) string {
		read++
		return password
	}
	tt.RefuseFile(apiSecret)
	tt.Configure(cfg)
	request := func(ref map[string]string) Request {
		s := sftpSettings(p, fp, "")
		s["password"] = ref
		return Request{Kind: "sftp-remote", Settings: settings(t, s), EndpointID: "12"}
	}
	for name, ref := range map[string]map[string]string{
		"the intake token":       {"env": "LIBREDI_CONNECTORS_API_TOKEN"},
		"the service secret":     {"file": apiSecret},
		"the gateway's":          {"env": "LIBREDI_HOOK_PW"},
		"the sweeper's API key":  {"file": sweepKey},
		"the database it names":  {"env": "LIBREDI_CONNECTORS_DB"},
		"the master keys":        {"env": "LIBREDI_MASTER_KEYS"},
		"the sealing keys":       {"env": "LIBREDI_SEAL_PRIVATE_KEYS"},
		"the public sealing key": {"env": "LIBREDI_SEAL_PUBLIC_KEY"},
		"the database":           {"env": "LIBREDI_DATABASE_URL"},
	} {
		if _, err := tt.Run(t.Context(), request(ref)); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%s: %v, want a refusal", name, err)
		}
	}
	if read != 0 {
		t.Fatalf("a variable was read %d times for a refused test", read)
	}
	// What the prefix is for still works.
	if res, err := tt.Run(t.Context(), request(map[string]string{"env": "LIBREDI_ENDPOINT_NEW_PW"})); err != nil || !res.OK {
		t.Errorf("a variable of a new endpoint: %s, %v", steps(res), err)
	}
}

func TestTheDropFolderOfAnEndpointIsTestedOnlyAsThatEndpoint(t *testing.T) {
	dir := t.TempDir()
	drop := filepath.Join(dir, "retail")
	if err := os.Mkdir(drop, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "retail-link")
	if err := os.Symlink(drop, link); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(dir, "new")
	if err := os.Mkdir(other, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &service.Config{
		Endpoints: []service.Endpoint{{ID: "12", Name: "retail", Kind: "folder",
			Folder: &dropfolder.Config{Dir: drop}}},
		ConnectionTest: &service.ConnectionTestConfig{AllowedDirs: []string{dir}},
	}
	tt := tester()
	tt.Configure(cfg)
	test := func(id, path string) (Result, error) {
		return tt.Run(t.Context(), Request{Kind: "local-folder", EndpointID: id, Write: true,
			Settings: settings(t, map[string]any{"dir": path})})
	}
	for _, path := range []string{drop, link} {
		if res, err := test("12", path); err != nil || !res.OK {
			t.Fatalf("the endpoint's own folder, %s: %s, %v", path, steps(res), err)
		}
	}
	for name, path := range map[string]string{"by its name": drop, "by a link": link} {
		for _, id := range []string{"13", ""} {
			if _, err := test(id, path); !errors.Is(err, ErrBadRequest) {
				t.Errorf("another endpoint's test of the folder %s (%q): %v", name, id, err)
			}
		}
	}
	// A folder no endpoint uses, for an endpoint not configured yet.
	if res, err := test("", other); err != nil || !res.OK {
		t.Errorf("a new folder: %s, %v", steps(res), err)
	}
}

func TestAWebhookIsTheSameDestinationOnlyAtTheSamePath(t *testing.T) {
	at := func(raw string) Destination {
		t.Helper()
		d, ok := webhookDestination(raw)
		if !ok {
			t.Fatalf("%s is not a webhook URL", raw)
		}
		return d
	}
	base := at("https://erp.example/hooks/edi?tenant=1")
	for _, same := range []string{"https://ERP.example:443/hooks/edi?tenant=1", "https://erp.example./hooks/edi?tenant=1"} {
		if !base.same(at(same)) {
			t.Errorf("%s is another destination", same)
		}
	}
	for _, other := range []string{"https://erp.example/hooks/other?tenant=1", "https://erp.example/hooks/edi",
		"https://erp.example/hooks/edi?tenant=2", "https://erp.example/hooks/edi/?tenant=1", "http://erp.example/hooks/edi?tenant=1"} {
		if base.same(at(other)) {
			t.Errorf("%s is the same destination", other)
		}
	}
	if !at("https://erp.example").same(at("https://erp.example/")) {
		t.Error("no path is the root")
	}
}
