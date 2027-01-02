package service

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Twenty partners' servers that accept the connection and never answer are polled a few at a time,
// and the ERP's folder is read meanwhile: it does not wait for a place behind them.
func TestSilentServersHoldAFewPollsAndNotTheFolders(t *testing.T) {
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	var connected atomic.Int32
	go func() {
		var open []net.Conn // kept: a connection collected as garbage is closed
		for {
			conn, err := silent.Accept()
			if err != nil {
				for _, c := range open {
					_ = c.Close()
				}
				return
			}
			open = append(open, conn) // and nothing more
			connected.Add(1)
		}
	}()

	root := t.TempDir()
	src := filepath.Join(root, "erp-out")
	if err := os.MkdirAll(src, 0o750); err != nil {
		t.Fatal(err)
	}
	api := &fakeIntake{archive: &archive.Filesystem{Root: filepath.Join(root, "archive")}}
	apiSrv := httptest.NewServer(api)
	defer apiSrv.Close()
	cfg := &Config{
		ReplicaID:  "test-replica",
		ArchiveDir: filepath.Join(root, "archive"),
		Intake:     &IntakeConfig{URL: apiSrv.URL, Token: secret.Ref{Env: "SECRET"}, Environment: "test"},
		Polling:    &PollingConfig{Concurrency: 2},
		// It connects to the same servers, one after the other.
		CertificateCheck: &CertCheckConfig{Off: true},
	}
	for i := range 20 {
		cfg.Endpoints = append(cfg.Endpoints, Endpoint{Name: fmt.Sprint("partner-", i), Kind: KindSFTP,
			SFTP: &remote.SFTPConfig{Host: "127.0.0.1", Port: silent.Addr().(*net.TCPAddr).Port, User: "edi",
				Password:           secret.Ref{Env: "SECRET"},
				HostKeyFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
			Poll: &PollConfig{Dir: "/out", Interval: Duration(time.Minute)}})
	}
	// The last one of the configuration: its poller starts after the others'.
	cfg.Endpoints = append(cfg.Endpoints, Endpoint{Name: "erp-out", Kind: KindFolder, Folder: &dropfolder.Config{Dir: src},
		Poll: &PollConfig{Interval: Duration(50 * time.Millisecond)}})
	if err := cfg.Endpoints[20].Folder.Validate(); err != nil {
		t.Fatal(err)
	}
	svc, err := New(t.Context(), cfg, func(string) string { return "intake-token" }, slog.New(slog.DiscardHandler), Options{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { svc.Run(ctx, time.Second); close(done) }()
	defer func() { cancel(); <-done }()

	eventually(t, "the silent servers", func() bool { return connected.Load() == 2 })
	if err := os.WriteFile(filepath.Join(src, "invoice.csv"), []byte("a;b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the ERP's file", func() bool { api.mu.Lock(); defer api.mu.Unlock(); return len(api.received) == 1 })
	time.Sleep(200 * time.Millisecond) // the others would have connected too
	if n := connected.Load(); n != 2 {
		t.Errorf("%d servers polled at once, want 2", n)
	}
}

func TestPollingConcurrencyIsChecked(t *testing.T) {
	for concurrency, ok := range map[int]bool{-1: false, 0: true, 1: true, maxPollConcurrency: true, maxPollConcurrency + 1: false} {
		err := (&Config{ArchiveDir: t.TempDir(), Polling: &PollingConfig{Concurrency: concurrency}}).Validate()
		if got := err == nil || !strings.Contains(err.Error(), "polling.concurrency"); got != ok {
			t.Errorf("polling.concurrency %d: %v", concurrency, err)
		}
	}
}
