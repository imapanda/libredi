package service

import (
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

func TestCertificateTargetsFollowEachEndpoint(t *testing.T) {
	targets, err := certTargets(&Config{Intake: &IntakeConfig{Environment: "test"}, Endpoints: []Endpoint{
		{Name: "sftp", Environment: "production", SFTP: &remote.SFTPConfig{Host: "sftp.example", HostKeyFingerprint: "SHA256:x"}},
		{Name: "ftps", FTP: &remote.FTPConfig{Host: "ftp.example"}},
		{Name: "ftps-implicit", FTP: &remote.FTPConfig{Host: "ftp.example", TLS: remote.FTPImplicitTLS}},
		{Name: "ftp-plain", FTP: &remote.FTPConfig{Host: "ftp.example", TLS: remote.FTPPlaintext}},
		{Name: "hook", Webhook: &webhook.Config{URL: "https://erp.example:8443/hook"}},
		{Name: "hook-http", Webhook: &webhook.Config{URL: "http://erp.internal/hook", AllowHTTP: true}},
		{Name: "smtp", SMTP: &SMTPEndpoint{SMTPConfig: email.SMTPConfig{Server: email.Server{Host: "smtp.example"}}}},
		{Name: "imap", IMAP: &email.IMAPConfig{Server: email.Server{Host: "imap.example", TLS: email.TLSStartTLS}}},
		{Name: "folder"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][2]string{
		"sftp":          {certcheck.ProtoSSH, "sftp.example:22"},
		"ftps":          {certcheck.ProtoFTPExplicit, "ftp.example:21"},
		"ftps-implicit": {certcheck.ProtoTLS, "ftp.example:990"},
		"hook":          {certcheck.ProtoTLS, "erp.example:8443"},
		"smtp":          {certcheck.ProtoSMTPStartTLS, "smtp.example:587"},
		"imap":          {certcheck.ProtoIMAPStartTLS, "imap.example:143"},
	}
	if len(targets) != len(want) {
		t.Fatalf("targets %+v", targets)
	}
	for _, tg := range targets {
		if w := want[tg.Endpoint]; w[0] != tg.Protocol || w[1] != tg.Addr {
			t.Errorf("%s: %s %s, want %v", tg.Endpoint, tg.Protocol, tg.Addr, w)
		}
		// Each alert names its endpoint's environment (#437): its own, or the intake's.
		if want := map[bool]string{true: "production", false: "test"}[tg.Endpoint == "sftp"]; tg.Environment != want {
			t.Errorf("%s: environment %q, want %q", tg.Endpoint, tg.Environment, want)
		}
	}
}
