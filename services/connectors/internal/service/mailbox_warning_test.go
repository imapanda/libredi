package service

import (
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// A mailbox that takes its From headers as written says so each time the service starts; one that
// checks its senders says nothing (#674).
func TestAMailboxThatChecksNoSenderWarnsAtStart(t *testing.T) {
	mailbox := func(name, mode string) Endpoint {
		return Endpoint{Name: name, Kind: KindIMAP, Poll: &PollConfig{Interval: Duration(time.Hour)},
			IMAP: &email.IMAPConfig{Server: email.Server{Host: "imap.mail.example", User: "edi",
				Password: secret.Ref{Env: "MAIL_PASSWORD"}}, AllowedSenders: []string{"@partner.example"},
				RequireAuthentication: mode, AuthServID: "mx.mail.example"}}
	}
	cfg := &Config{
		ArchiveDir:       t.TempDir(),
		Intake:           &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		CertificateCheck: &CertCheckConfig{Off: true},
		Endpoints:        []Endpoint{mailbox("unchecked", email.AuthNone), mailbox("checked", "")},
	}
	var logs strings.Builder
	env := map[string]string{"INTAKE_TOKEN": "intake-token", "MAIL_PASSWORD": "not-a-real-password"}
	svc, err := New(t.Context(), cfg, func(k string) string { return env[k] },
		slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn})), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	var warned []string
	for line := range strings.Lines(logs.String()) {
		if strings.Contains(line, "the senders of this mailbox are not checked") {
			warned = append(warned, line)
		}
	}
	if len(warned) != 1 || !strings.Contains(warned[0], `"level":"WARN"`) || !strings.Contains(warned[0], `"endpoint":"unchecked"`) {
		t.Fatalf("warnings %q, want one, for the mailbox that checks no sender", warned)
	}
}
