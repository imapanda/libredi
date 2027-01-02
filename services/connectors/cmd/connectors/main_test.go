package main

import (
	"context"
	"encoding/base64"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/server"
)

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	return listener.Addr().(*net.TCPAddr).Port
}

func envWith(port int) func(string) string {
	return func(key string) string {
		if key == "PORT" {
			return strconv.Itoa(port)
		}
		return ""
	}
}

func TestHealthcheckSubcommand(t *testing.T) {
	t.Run("exits 1 when nothing listens", func(t *testing.T) {
		if code := run([]string{"healthcheck"}, envWith(freePort(t)), io.Discard); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
	})

	t.Run("exits 0 when the service is up", func(t *testing.T) {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- server.Serve(ctx, listener, server.New(name), time.Second) }()
		defer func() { cancel(); <-done }()

		port := listener.Addr().(*net.TCPAddr).Port
		deadline := time.Now().Add(3 * time.Second)
		code := 1
		for time.Now().Before(deadline) && code != 0 {
			code = run([]string{"healthcheck"}, envWith(port), io.Discard)
			time.Sleep(20 * time.Millisecond)
		}
		if code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
	})
}

func TestRunRejectsAnInvalidPort(t *testing.T) {
	env := func(key string) string {
		if key == "PORT" {
			return "not-a-port"
		}
		return ""
	}
	if code := run(nil, env, io.Discard); code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
}

func TestRunRejectsAnInvalidConfiguration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "connectors.json")
	if err := os.WriteFile(path, []byte(`{"endpoints":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := strconv.Itoa(free.Addr().(*net.TCPAddr).Port)
	_ = free.Close()
	env := func(key string) string {
		switch key {
		case "PORT":
			return port
		case "CONNECTORS_CONFIG":
			return path
		}
		return ""
	}
	var out strings.Builder
	if code := run(nil, env, &out); code != 2 || !strings.Contains(out.String(), "archiveDir is required") {
		t.Fatalf("exit code = %d, log %s", code, out.String())
	}
}

func TestRunRejectsBadObservabilitySettings(t *testing.T) {
	for key, value := range map[string]string{"LOG_LEVEL": "loud", "METRICS_PORT": "metrics"} {
		env := func(k string) string {
			if k == key {
				return value
			}
			return ""
		}
		if code := run(nil, env, io.Discard); code != 2 {
			t.Errorf("%s=%s: exit code %d, want 2", key, value, code)
		}
	}
}

func TestRewrapSecretsRejectsABadConfiguration(t *testing.T) {
	dir := t.TempDir()
	write := func(body string) string {
		p := filepath.Join(dir, "c.json")
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	const key = "k1:AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
	withDB := write(`{"archiveDir":"/a","database":{"env":"DB"},"endpoints":[]}`)
	noDB := write(`{"archiveDir":"/a","endpoints":[]}`)
	broken := write(`{"archiveDir":`)
	for name, env := range map[string]map[string]string{
		"no configuration": {"LIBREDI_SEAL_PRIVATE_KEYS": key},
		"broken file":      {"CONNECTORS_CONFIG": broken, "LIBREDI_SEAL_PRIVATE_KEYS": key},
		"missing file":     {"CONNECTORS_CONFIG": filepath.Join(dir, "none.json"), "LIBREDI_SEAL_PRIVATE_KEYS": key},
		"no database":      {"CONNECTORS_CONFIG": noDB, "LIBREDI_SEAL_PRIVATE_KEYS": key},
		"no keyring":       {"CONNECTORS_CONFIG": withDB, "DB": "postgres://u@127.0.0.1:1/x"},
		"bad keyring":      {"CONNECTORS_CONFIG": withDB, "DB": "postgres://u@127.0.0.1:1/x", "LIBREDI_SEAL_PRIVATE_KEYS": "k1:SECRET-NOT-A-KEY"},
		"database unset":   {"CONNECTORS_CONFIG": withDB, "LIBREDI_SEAL_PRIVATE_KEYS": key},
	} {
		var out strings.Builder
		getenv := func(k string) string { return env[k] }
		if code := run([]string{"rewrap-secrets"}, getenv, &out); code != 2 {
			t.Errorf("%s: exit code %d, want 2: %s", name, code, out.String())
		}
		if strings.Contains(out.String(), "SECRET-NOT-A-KEY") || strings.Contains(out.String(), "AQIDBAUG") {
			t.Errorf("%s: the log shows a key: %s", name, out.String())
		}
	}
}

func TestSealPublicKeyPrintsTheApisLineAndNothingSecret(t *testing.T) {
	const private = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
	var out strings.Builder
	env := map[string]string{"LIBREDI_SEAL_PRIVATE_KEYS": "k2:" + private + ",k1:ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8="}
	if code := run([]string{"seal-public-key"}, func(k string) string { return env[k] }, &out); code != 0 {
		t.Fatalf("exit code %d: %s", code, out.String())
	}
	ring, err := secret.ParseKeyring(env["LIBREDI_SEAL_PRIVATE_KEYS"])
	if err != nil {
		t.Fatal(err)
	}
	if got := out.String(); got != "LIBREDI_SEAL_PUBLIC_KEY="+ring.PublicKey()+"\n" || strings.Contains(got, private) {
		t.Errorf("printed %q", got)
	}
	out.Reset()
	if code := run([]string{"seal-public-key"}, func(string) string { return "" }, &out); code != 2 {
		t.Errorf("without keys: exit code %d", code)
	}
}

func TestRewrapSecretsListensOnNoPortAndFailsWhenTheDatabaseIsDown(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "c.json")
	if err := os.WriteFile(path, []byte(`{"archiveDir":"/a","database":{"env":"DB"},"endpoints":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// A port in use by this test: the subcommand would fail to listen if it tried.
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busy.Close() }()
	env := map[string]string{"CONNECTORS_CONFIG": path, "LIBREDI_SEAL_PRIVATE_KEYS": "k1:AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=",
		"DB": "postgres://u:pw@" + net.JoinHostPort("127.0.0.1", "1") + "/x?connect_timeout=2", "PORT": strconv.Itoa(busy.Addr().(*net.TCPAddr).Port)}
	var out strings.Builder
	if code := run([]string{"rewrap-secrets"}, func(k string) string { return env[k] }, &out); code != 1 {
		t.Fatalf("exit code %d, want 1: %s", code, out.String())
	}
	if strings.Contains(out.String(), "pw@") || strings.Contains(out.String(), "cannot listen") {
		t.Errorf("%s", out.String())
	}
}

// check-endpoints writes one line of four fields for each endpoint, and its exit code says whether
// one failed; a configuration it cannot use is a line too.
func TestCheckEndpoints(t *testing.T) {
	dir := t.TempDir()
	check := func(config string) (int, []string) {
		path := filepath.Join(dir, "connectors.json")
		if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		var out strings.Builder
		code := run([]string{"check-endpoints"}, func(key string) string {
			if key == "CONNECTORS_CONFIG" {
				return path
			}
			return ""
		}, &out)
		lines := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
		slices.Sort(lines) // each comes as soon as its endpoint answers
		for _, line := range lines {
			if line != "" && strings.Count(line, "\t") != 3 {
				t.Errorf("not four fields: %q", line)
			}
		}
		return code, lines
	}

	if code, lines := check(`{"archiveDir": "/archive", "endpoints": []}`); code != 0 || lines[0] != "" {
		t.Errorf("no endpoint: exit code %d, %q", code, lines)
	}
	folder := `{"name": "erp", "kind": "folder", "environment": "test", "folder": {"dir": "` + dir + `"}}`
	if code, lines := check(`{"archiveDir": "/archive", "endpoints": [` + folder + `]}`); code != 0 || !strings.HasPrefix(lines[0], "pass\ttest/erp\t") {
		t.Errorf("a folder: exit code %d, %q", code, lines)
	}
	missing := strings.Replace(strings.Replace(folder, `"erp"`, `"gone"`, 1), dir, dir+"/gone", 1)
	code, lines := check(`{"archiveDir": "/archive", "endpoints": [` + folder + `,` + missing + `]}`)
	if code != 1 || len(lines) != 2 || !strings.HasPrefix(lines[0], "fail\ttest/gone\t") {
		t.Errorf("a missing folder: exit code %d, %q", code, lines)
	}
	// Every problem of the configuration, on one line.
	code, lines = check(`{"endpoints": [{"name": "x", "kind": "folder"}]}`)
	if code != 2 || len(lines) != 1 || !strings.HasPrefix(lines[0], "fail\tconfiguration\t") || !strings.Contains(lines[0], "archiveDir is required") {
		t.Errorf("a bad configuration: exit code %d, %q", code, lines)
	}
	if code := run([]string{"check-endpoints"}, func(string) string { return "" }, io.Discard); code != 2 {
		t.Errorf("no configuration: exit code %d, want 2", code)
	}
}

func TestAnUnknownCommandStartsNothing(t *testing.T) {
	var out strings.Builder
	if code := run([]string{"check-everything"}, func(string) string { return "" }, &out); code != 2 || !strings.Contains(out.String(), "unknown command") {
		t.Errorf("exit code %d, %s", code, out.String())
	}
}

// check-config says all that would stop the start, at once, and starts nothing: no partner of the
// configuration is called.
func TestCheckConfig(t *testing.T) {
	dir := t.TempDir()
	called := make(chan struct{}, 1)
	partner := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called <- struct{}{} }))
	defer partner.Close()
	check := func(config string, env map[string]string) (int, []string) {
		path := filepath.Join(dir, "connectors.json")
		if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		var out strings.Builder
		code := run([]string{"check-config"}, func(key string) string {
			if key == "CONNECTORS_CONFIG" {
				return path
			}
			return env[key]
		}, &out)
		return code, strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	}
	config := `{"archiveDir": "` + dir + `", "database": {"env": "DSN"}, "deliver": {},
		"intake": {"url": "` + partner.URL + `", "token": {"env": "INTAKE"}, "environment": "test"},
		"sftpGateway": {"username": "hook", "password": {"env": "HOOK"},
			"sweep": {"url": "` + partner.URL + `", "apiKey": {"env": "KEY"}, "account": "libredi-sweeper"}},
		"egress": {"allow": ["127.0.0.0/8"]},
		"endpoints": [
			{"name": "drop", "kind": "folder", "environment": "test", "folder": {"dir": "` + dir + `"}, "poll": {"interval": "10s"}},
			{"name": "acme", "kind": "webhook", "environment": "test", "webhook": {"url": "` + partner.URL + `", "allowHttp": true, "secret": {"env": "ACME"}}}]}`
	whole := map[string]string{"INTAKE": "token", "HOOK": "a-password", "KEY": "a-key", "ACME": "a-secret-of-the-partner",
		"DSN": "postgres://libredi@127.0.0.1:1/libredi"}
	code, lines := check(config, whole)
	if code != 0 || len(lines) != 1 || lines[0] != "OK: the connectors would start, with 2 endpoints." {
		t.Errorf("a good configuration: exit code %d, %q", code, lines)
	}
	code, lines = check(config, nil)
	if code != 1 || len(lines) != 6 || !strings.HasPrefix(lines[5], "The connectors would not start as they should: 5 to fix in ") {
		t.Errorf("no secret at all: exit code %d, %q", code, lines)
	}
	for i, want := range []string{"database: ", "intake: ", "sftpGateway: ", "sftpGateway.sweep: ", `endpoint "acme": `} {
		if i < len(lines) && !strings.HasPrefix(lines[i], want) {
			t.Errorf("line %d: %q, want %q", i, lines[i], want)
		}
	}
	// What the new version refuses, and the one before took.
	code, lines = check(strings.Replace(config, `"deliver": {}`, `"deliver": {"concurrency": 200}`, 1), whole)
	if code != 1 || !strings.Contains(lines[0], "deliver.concurrency") {
		t.Errorf("a value out of bounds: exit code %d, %q", code, lines)
	}
	// A mailbox that the start would leave off, and say so in its log only.
	mailbox := strings.Replace(config, `"endpoints": [`, `"endpoints": [{"name": "orders", "kind": "imap", "environment": "test",
		"poll": {"interval": "1m"}, "imap": {"host": "mail.invalid", "user": "edi", "password": {"env": "ACME"}, "allowedSenders": ["@partner.invalid"]}},`, 1)
	code, lines = check(mailbox, whole)
	if code != 1 || len(lines) != 2 || !strings.HasPrefix(lines[0], `endpoint "orders" would stay off: `) {
		t.Errorf("a mailbox without authServId: exit code %d, %q", code, lines)
	}
	// A stored secret that nothing opens does not hide the other mistakes.
	stored := strings.Replace(config, `{"env": "ACME"}`, `{"stored": "secret"}`, 1)
	stored = strings.Replace(stored, `"name": "acme"`, `"name": "acme", "id": "7"`, 1)
	delete(whole, "HOOK")
	code, lines = check(stored, whole)
	if code != 1 || len(lines) != 3 || !strings.Contains(lines[0], secret.KeysVariable) || !strings.HasPrefix(lines[1], "sftpGateway: ") {
		t.Errorf("a stored secret without its key: exit code %d, %q", code, lines)
	}
	if code := run([]string{"check-config"}, func(string) string { return "" }, io.Discard); code != 2 {
		t.Errorf("no configuration: exit code %d, want 2", code)
	}
	select {
	case <-called:
		t.Error("a partner was called")
	default:
	}
}

// A connection string that cannot be read is said without a word of it, whatever its form: what the
// command prints is made to be copied into a ticket.
func TestCheckEndpointsKeepsTheConnectionStringToItself(t *testing.T) {
	path := filepath.Join(t.TempDir(), "connectors.json")
	config := `{"archiveDir": "/archive", "database": {"env": "DSN"}, "endpoints": []}`
	if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, dsn := range []string{
		"host=postgres user=libredi password=tulip of zanzibar",
		"tulip-of-zanzibar",
		"postgres://libredi:tulip-of-zanzibar@postgres:port/libredi",
	} {
		env := map[string]string{"CONNECTORS_CONFIG": path, "DSN": dsn,
			"LIBREDI_SEAL_PRIVATE_KEYS": "2027-01:" + base64.StdEncoding.EncodeToString(make([]byte, 32))}
		var out strings.Builder
		code := run([]string{"check-endpoints"}, func(key string) string { return env[key] }, &out)
		if code != 1 || !strings.HasPrefix(out.String(), "fail\tsealing keys\t") || strings.Contains(out.String(), "zanzibar") {
			t.Errorf("exit code %d: %s", code, out.String())
		}
	}
}

func TestAFieldStaysOnItsLineAsItIsShown(t *testing.T) {
	if got := oneLine("a\tb\u202ec\u200bd\ufeffe\u2028f\u061cg\x1b[2Jh é"); got != "a b c d e f g [2Jh é" {
		t.Errorf("%q", got)
	}
}
