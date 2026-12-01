package main

import (
	"context"
	"io"
	"net"
	"os"
	"path/filepath"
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
