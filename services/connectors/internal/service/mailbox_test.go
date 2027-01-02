package service

import (
	"context"
	"crypto/tls"
	"encoding/pem"
	"log/slog"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Two endpoints on one source are refused when both would take the same files (#783), and may share a
// mailbox when each has its own senders, or a folder when each has its own file names.
func TestEndpointsOnOneSourceEachHaveTheirFiles(t *testing.T) {
	mailbox := func(name, host string, port int, box string, senders ...string) Endpoint {
		return Endpoint{Name: name, Kind: KindIMAP, Poll: &PollConfig{Interval: Duration(time.Minute)},
			IMAP: &email.IMAPConfig{Server: email.Server{Host: host, Port: port, User: "edi", Password: secret.Ref{Env: "P"}},
				Mailbox: box, AllowedSenders: senders, AuthServID: "mx.example"}}
	}
	folder := func(name, host string, port int, dir, pattern string) Endpoint {
		return Endpoint{Name: name, Kind: KindSFTP, Poll: &PollConfig{Interval: Duration(time.Minute), Dir: dir, Pattern: pattern},
			SFTP: &remote.SFTPConfig{Host: host, Port: port, User: "edi", Password: secret.Ref{Env: "P"}, HostKeyFingerprint: "SHA256:" + strings.Repeat("A", 43)}}
	}
	for name, c := range map[string]struct {
		a, b Endpoint
		want string
	}{
		"senders apart":        {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "IMAP.example", 993, "inbox", "edi@two.example"), ""},
		"the same sender":      {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "imap.example", 0, "", "@x.example", "@One.example"), "the mail of @one.example"},
		"a sender in a domain": {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "IMAP.example", 993, "INBOX", "edi@one.example"), "the mail of edi@one.example"},
		"a domain of a sender": {mailbox("a", "imap.example", 0, "", "edi@one.example"), mailbox("b", "imap.example", 0, "", "@one.example"), "the mail of edi@one.example"},
		"an account in capitals": {mailbox("a", "imap.example.", 0, "", "@one.example"), func() Endpoint {
			e := mailbox("b", "imap.example", 0, "", "@one.example")
			e.IMAP.User = "EDI"
			return e
		}(), "the mail of @one.example"},
		"a domain under the other's":        {mailbox("a", "imap.example", 0, "", "@sub.one.example"), mailbox("b", "imap.example", 0, "", "@one.example"), "the mail of @sub.one.example"},
		"an address under the other's":      {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "imap.example", 0, "", "edi@sub.one.example"), "the mail of edi@sub.one.example"},
		"a name that ends like the other's": {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "imap.example", 0, "", "@none.example"), ""},
		"another port of the server":        {mailbox("a", "imap.example", 993, "", "@one.example"), mailbox("b", "imap.example", 143, "", "@one.example"), "the mail of @one.example"},
		"another mailbox":                   {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "imap.example", 0, "Orders", "@one.example"), ""},
		"another server":                    {mailbox("a", "imap.example", 0, "", "@one.example"), mailbox("b", "imap2.example", 0, "", "@one.example"), ""},
		"one folder":                        {folder("a", "sftp.example", 0, "/out", "*.edi"), folder("b", "SFTP.example", 22, "/out/", "*.edi"), "folder of the same server"},
		"one folder, all its files":         {folder("a", "sftp.example", 0, "/out", "*.edi"), folder("b", "sftp.example", 22, "/out", ""), "folder of the same server"},
		"one folder, other names":           {folder("a", "sftp.example", 0, "/out", "*.edi"), folder("b", "sftp.example", 0, "/out", "*.csv"), ""},
		"another folder":                    {folder("a", "sftp.example", 0, "/out", ""), folder("b", "sftp.example", 0, "/in", ""), ""},
	} {
		cfg := Config{ArchiveDir: t.TempDir(), Intake: &IntakeConfig{URL: "http://127.0.0.1:1", Token: secret.Ref{Env: "T"}, Environment: "test"},
			Endpoints: []Endpoint{c.a, c.b}}
		err := cfg.Validate()
		if c.want == "" && err != nil || c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want) || !strings.Contains(err.Error(), `endpoints "a" and "b"`)) {
			t.Errorf("%s: %v, want %q", name, err, c.want)
		}
		if name == "senders apart" {
			if others := cfg.otherSenders()["test/a"]; len(others) != 1 || others[0] != "edi@two.example" {
				t.Errorf("the other senders of a: %v", others)
			}
			// Of another environment too: one mailbox for the test and the production of a partner.
			cfg.Endpoints[1].Name, cfg.Endpoints[1].Environment = "a", "production"
			if others := cfg.otherSenders()["production/a"]; len(others) != 1 || others[0] != "@one.example" {
				t.Errorf("the other senders in production: %v", others)
			}
		}
		if name == "another mailbox" && len(cfg.otherSenders()) != 0 {
			t.Error("the senders of another mailbox are not this one's business")
		}
	}
}

// One mailbox for two partners, from the mail to the message: each file is recorded as its endpoint's,
// whichever looks first, and an EDI part without a name has one the api takes (#783, #908).
func TestServiceTakesTheMailOfTwoPartnersFromOneMailbox(t *testing.T) {
	https := httptest.NewUnstartedServer(nil) // for its certificate, of 127.0.0.1
	https.StartTLS()
	defer https.Close()
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: https.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: https.TLS.Certificates, MinVersion: tls.VersionTLS12})
	if err != nil {
		t.Fatal(err)
	}
	user, mem := imapmemserver.NewUser("edi", "mail-password"), imapmemserver.New()
	mem.AddUser(user)
	if err := user.Create("INBOX", nil); err != nil {
		t.Fatal(err)
	}
	for _, from := range []string{"one.example", "two.example", "one.example"} {
		mail := "Authentication-Results: mx.example; dmarc=pass header.from=" + from + "\r\nFrom: orders@" + from +
			"\r\nMIME-Version: 1.0\r\nContent-Type: application/edifact\r\n\r\nUNH+" + from
		if _, err := user.Append("INBOX", mailLiteral{strings.NewReader(mail)}, &imap.AppendOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	srv := imapserver.New(&imapserver.Options{Caps: imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapMove: {}},
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		}})
	go func() { _ = srv.Serve(ln) }()
	defer func() { _ = srv.Close() }()

	archiveDir := t.TempDir()
	in := &fakeIntake{archive: &archive.Filesystem{Root: archiveDir}}
	inSrv := httptest.NewServer(in)
	defer inSrv.Close()
	endpoint := func(name, sender string) Endpoint {
		return Endpoint{Name: name, Kind: KindIMAP, Poll: &PollConfig{Interval: Duration(time.Second)},
			IMAP: &email.IMAPConfig{Server: email.Server{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi",
				Password: secret.Ref{Env: "MAIL_PASSWORD"}, CAFile: ca}, AllowedSenders: []string{sender}, AuthServID: "mx.example"}}
	}
	cfg := &Config{ReplicaID: "r1", ArchiveDir: archiveDir, CertificateCheck: &CertCheckConfig{Off: true},
		Intake:    &IntakeConfig{URL: inSrv.URL, Token: secret.Ref{Env: "INTAKE_TOKEN"}, Environment: "test"},
		Endpoints: []Endpoint{endpoint("partner-one", "@one.example"), endpoint("partner-two", "orders@two.example")}}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"INTAKE_TOKEN": "intake-token", "MAIL_PASSWORD": "mail-password"}
	svc, err := New(t.Context(), cfg, func(k string) string { return env[k] }, slog.New(slog.DiscardHandler), Options{})
	if err != nil {
		t.Fatal(err)
	}
	// One after the other: the first must leave the mail of the second as it is.
	unread := func() uint32 {
		t.Helper()
		st, err := user.Status("INBOX", &imap.StatusOptions{NumUnseen: true})
		if err != nil {
			t.Fatal(err)
		}
		return *st.NumUnseen
	}
	received := func() int { in.mu.Lock(); defer in.mu.Unlock(); return len(in.received) }
	poll := func(i int) {
		t.Helper()
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { svc.pollers[i](ctx); close(done) }()
		eventually(t, "the files of an endpoint", func() bool { return received() == 2+i && unread() == uint32(1-i) })
		time.Sleep(1200 * time.Millisecond) // and a poll more, which changes nothing
		cancel()
		<-done
		if received() != 2+i || unread() != uint32(1-i) {
			t.Fatalf("endpoint %d: %d files in all, %d mails unread", i, received(), unread())
		}
	}
	poll(0)
	poll(1)
	files := map[string]int{}
	for _, f := range in.received {
		if f.RemoteName == nil || *f.RemoteName != "part-1.edi" {
			t.Errorf("a file with the name %v, want part-1.edi", f.RemoteName)
		}
		files[*f.EndpointId]++
	}
	if files["partner-one"] != 2 || files["partner-two"] != 1 {
		t.Fatalf("files by endpoint: %v, want two and one", files)
	}
}

type mailLiteral struct{ *strings.Reader }

func (l mailLiteral) Size() int64 { return int64(l.Len()) }
