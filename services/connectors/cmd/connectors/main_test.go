package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/server"
	"github.com/imapanda/libredi/services/connectors/internal/service"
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

// The port stops the service, and the level of its logs does not.
func TestRunRejectsBadObservabilitySettings(t *testing.T) {
	env := func(k string) string {
		return map[string]string{"LOG_LEVEL": "loud", "METRICS_PORT": "metrics"}[k]
	}
	var out strings.Builder
	if code := run(nil, env, &out); code != 2 || !strings.Contains(out.String(), "METRICS_PORT") {
		t.Errorf("exit code %d, want 2 for METRICS_PORT, log %s", code, out.String())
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

// #159: LIBREDI_SHADOW_DIR puts the whole process in shadow mode: a connection test reaches
// nothing, and the destination guard refuses what the configuration allows, should any other path
// try. A folder that cannot be used stops the start: the service never runs without the mode that
// was asked for.
func TestShadowModeOfTheProcess(t *testing.T) {
	t.Cleanup(egress.Reset)
	dir := t.TempDir()
	path := filepath.Join(dir, "connectors.json")
	configure := func(shadow string) {
		if err := os.WriteFile(path, []byte(`{"archiveDir":"`+dir+`","egress":{"allow":["127.0.0.0/8","localhost"]},"endpoints":[]`+shadow+`}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	configure(`,"shadow":true`)
	outside, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = outside.Close() }()
	port := freePort(t)
	env := map[string]string{"PORT": strconv.Itoa(port), "CONNECTORS_CONFIG": path, "CONNECTORS_API_SECRET": "service-secret", service.ShadowVariable: dir}
	getenv := func(key string) string { return env[key] }

	done := make(chan int, 1)
	go func() { done <- run(nil, getenv, io.Discard) }()
	url := "http://127.0.0.1:" + strconv.Itoa(port)
	deadline := time.Now().Add(5 * time.Second)
	for run([]string{"healthcheck"}, getenv, io.Discard) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("the service does not answer")
		}
		time.Sleep(20 * time.Millisecond)
	}
	request, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, url+"/v1/endpoints/test",
		strings.NewReader(`{"kind":"http-webhook","settings":{"url":"http://`+outside.Addr().String()+`/hook"}}`))
	request.Header.Set("Authorization", "Bearer service-secret")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	answer, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || !strings.Contains(string(answer), `"code":"SHADOW_MODE"`) {
		t.Errorf("the connection test answers %d %s", response.StatusCode, answer)
	}
	for _, address := range []string{outside.Addr().String(), "localhost:" + strconv.Itoa(outside.Addr().(*net.TCPAddr).Port)} {
		if conn, err := egress.Dial(t.Context(), "tcp", address, time.Second); !errors.Is(err, egress.ErrForbidden) {
			t.Errorf("a connection to %s is not refused: %v, %v", address, conn, err)
		}
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if code := <-done; code != 0 {
		t.Errorf("exit code %d, want 0", code)
	}

	// The mode lost on one side (an upgrade that drops compose.shadow.yaml, a configuration file
	// written again), or its folder gone: nothing starts.
	for name, c := range map[string]struct{ dir, config, want string }{
		"the variable lost":      {"", `,"shadow":true`, "LIBREDI_SHADOW_DIR is not set"},
		"the configuration lost": {dir, ``, "does not say"},
		"the folder gone":        {filepath.Join(dir, "missing"), `,"shadow":true`, "no such file"},
	} {
		env[service.ShadowVariable] = c.dir
		configure(c.config)
		var out strings.Builder
		if code := run(nil, getenv, &out); code != 2 || !strings.Contains(out.String(), c.want) {
			t.Errorf("%s: exit code %d, want 2; log %s", name, code, out.String())
		}
	}
}
