package service

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// In shadow mode, a file for a user of our own gateway goes to the shadow folder as any other: the
// partner looks into its out folder, and would take a copy for the order.
func TestShadowModeKeepsFilesOutOfTheGatewaysOutFolders(t *testing.T) {
	gateway := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || strings.Contains(r.URL.RawQuery, "out") {
			t.Errorf("the gateway is asked: %s %s", r.Method, r.URL)
		}
	}))
	defer gateway.Close()
	cfg := &Config{
		Shadow:     true,
		ArchiveDir: t.TempDir(),
		Intake:     &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "T"}, Environment: "test"},
		SFTPGateway: &SFTPGatewayConfig{Username: "sftpgo", Password: secret.Ref{Env: "T"}, Endpoints: map[string]string{"retail": "retail-sftp"},
			Sweep: &SweepConfig{URL: gateway.URL, APIKey: secret.Ref{Env: "T"}, Account: "libredi-sweeper", Interval: Duration(time.Hour)}},
	}
	shadow := t.TempDir()
	svc, err := New(t.Context(), cfg, func(string) string { return "id.key" }, slog.New(slog.DiscardHandler), Options{Shadow: shadow})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	ref, _, err := svc.archive.Put(t.Context(), strings.NewReader("UNB+DESPATCH'"))
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.senders[senderKey("test", "retail-sftp")](t.Context(), Delivery{Endpoint: "retail-sftp", FileName: "despatch.edi", Ref: string(ref)}); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(shadow, "test", "retail-sftp", "despatch.edi")); err != nil || string(got) != "UNB+DESPATCH'" {
		t.Errorf("in the shadow folder: %q, %v", got, err)
	}
}
