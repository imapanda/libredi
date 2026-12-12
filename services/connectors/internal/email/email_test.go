package email

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	gomail "github.com/emersion/go-message/mail"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

const testPassword = "not-a-real-password"

func env(name string) string {
	if name == "MAIL_PASSWORD" {
		return testPassword
	}
	return ""
}

// testTLS returns a server TLS configuration for 127.0.0.1 and the path of its CA file.
func testTLS(t *testing.T) (*tls.Config, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "127.0.0.1"},
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	caFile := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12}, caFile
}

func listen(t *testing.T, tlsConfig *tls.Config) (net.Listener, int) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if tlsConfig != nil && err == nil {
		ln = tls.NewListener(ln, tlsConfig)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln, ln.Addr().(*net.TCPAddr).Port
}

type literal struct {
	*bytes.Reader
}

func (l literal) Size() int64 { return int64(l.Len()) }

// message builds a mail with one attachment per name -> content pair.
func message(t *testing.T, from, id string, attachments map[string]string) []byte {
	t.Helper()
	var h gomail.Header
	h.SetAddressList("From", []*gomail.Address{{Address: from}})
	h.SetAddressList("To", []*gomail.Address{{Address: "edi@libredi.test"}})
	h.SetSubject("orders")
	h.SetMessageID(id)
	var buf bytes.Buffer
	w, err := gomail.CreateWriter(&buf, h)
	if err != nil {
		t.Fatal(err)
	}
	var text gomail.InlineHeader
	text.SetContentType("text/plain", nil)
	tw, _ := w.CreateSingleInline(text)
	_, _ = io.WriteString(tw, "see attached")
	_ = tw.Close()
	for name, content := range attachments {
		var ah gomail.AttachmentHeader
		ah.SetFilename(name)
		aw, _ := w.CreateAttachment(ah)
		_, _ = io.WriteString(aw, content)
		_ = aw.Close()
	}
	_ = w.Close()
	return buf.Bytes()
}

// startIMAP serves an in-memory IMAPS server holding the given messages in INBOX.
func startIMAP(t *testing.T, messages ...[]byte) (IMAPConfig, *imapmemserver.User) {
	t.Helper()
	tlsConfig, caFile := testTLS(t)
	user := imapmemserver.NewUser("edi", testPassword)
	for _, mailbox := range []string{"INBOX", "Processed"} {
		if err := user.Create(mailbox, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, m := range messages {
		if _, err := user.Append("INBOX", literal{bytes.NewReader(m)}, &imap.AppendOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	mem := imapmemserver.New()
	mem.AddUser(user)
	srv := imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		},
		Caps: imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapMove: {}},
	})
	ln, port := listen(t, tlsConfig)
	go func() { _ = srv.Serve(ln) }()
	return IMAPConfig{
		Server: Server{Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "MAIL_PASSWORD"},
			CAFile: caFile, Timeout: config.Duration(5 * time.Second)},
		AllowedSenders: []string{"@partner.test"},
	}, user
}

func unseen(t *testing.T, u *imapmemserver.User, mailbox string) uint32 {
	t.Helper()
	st, err := u.Status(mailbox, &imap.StatusOptions{NumMessages: true, NumUnseen: true})
	if err != nil {
		t.Fatal(err)
	}
	return *st.NumUnseen
}

func TestIMAPPollKeepsAllowedAttachmentsOnce(t *testing.T) {
	cfg, user := startIMAP(t,
		message(t, "orders@partner.test", "1@partner.test", map[string]string{"orders.edi": "UNH+1+ORDERS'"}),
		message(t, "intruder@evil.test", "2@evil.test", map[string]string{"orders.edi": "forged"}),
		message(t, "Orders@Partner.Test", "3@partner.test", nil),
	)
	a := &archive.Memory{}
	var rejected []string
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = a, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(from, _ string) { rejected = append(rejected, from) }

	got, err := p.PollOnce(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Filename != "orders.edi" || got[0].MessageID != "1@partner.test" || a.Len() != 1 {
		t.Fatalf("got %+v", got)
	}
	if len(rejected) != 1 || rejected[0] != "intruder@evil.test" {
		t.Fatalf("rejected %v", rejected)
	}
	if n := unseen(t, user, "INBOX"); n != 0 {
		t.Fatalf("%d messages left unseen", n)
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("second poll: %v, %v", got, err)
	}
}

func TestIMAPPollMovesMessagesAndRetriesFailedDeliveries(t *testing.T) {
	cfg, user := startIMAP(t, message(t, "orders@partner.test", "1@partner.test",
		map[string]string{"a.edi": "A", `..\..\b.edi`: "B"}))
	cfg.MoveTo = "Processed"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	fail := true
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error {
		if fail {
			return errors.New("queue down")
		}
		return nil
	}
	if _, err := p.PollOnce(t.Context()); err == nil {
		t.Fatal("no error for a failed delivery")
	}
	if n := unseen(t, user, "INBOX"); n != 1 {
		t.Fatalf("the message should stay unseen for a retry, %d unseen", n)
	}
	fail = false
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 2 {
		t.Fatalf("got %+v, %v", got, err)
	}
	for _, r := range got {
		if strings.ContainsAny(r.Filename, `/\`) {
			t.Errorf("unsafe file name %q", r.Filename)
		}
	}
	st, _ := user.Status("Processed", &imap.StatusOptions{NumMessages: true})
	if *st.NumMessages != 1 {
		t.Fatalf("%d messages in Processed", *st.NumMessages)
	}
}

type smtpBackend struct {
	mu        sync.Mutex
	messages  [][]byte
	failFirst atomic.Int32
}

func (b *smtpBackend) NewSession(*smtp.Conn) (smtp.Session, error) { return &smtpSession{b: b}, nil }

type smtpSession struct {
	b      *smtpBackend
	authed bool
}

func (s *smtpSession) AuthMechanisms() []string { return []string{sasl.Plain} }
func (s *smtpSession) Auth(string) (sasl.Server, error) {
	return sasl.NewPlainServer(func(_, user, pass string) error {
		if user != "edi" || pass != testPassword {
			return errors.New("denied")
		}
		s.authed = true
		return nil
	}), nil
}
func (s *smtpSession) Mail(string, *smtp.MailOptions) error {
	if !s.authed {
		return smtp.ErrAuthRequired
	}
	return nil
}
func (s *smtpSession) Rcpt(to string, _ *smtp.RcptOptions) error {
	if strings.HasSuffix(to, "@unknown.test") {
		return &smtp.SMTPError{Code: 550, Message: "no such user"}
	}
	return nil
}
func (s *smtpSession) Data(r io.Reader) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	if s.b.failFirst.Add(-1) >= 0 {
		return &smtp.SMTPError{Code: 451, Message: "try again later"}
	}
	s.b.mu.Lock()
	defer s.b.mu.Unlock()
	s.b.messages = append(s.b.messages, b)
	return nil
}
func (s *smtpSession) Reset()        {}
func (s *smtpSession) Logout() error { return nil }

func startSMTP(t *testing.T) (SMTPConfig, *smtpBackend) {
	t.Helper()
	tlsConfig, caFile := testTLS(t)
	be := &smtpBackend{}
	srv := smtp.NewServer(be)
	srv.Domain, srv.TLSConfig = "localhost", tlsConfig
	ln, port := listen(t, nil)
	go func() { _ = srv.Serve(ln) }()
	return SMTPConfig{
		Server: Server{Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "MAIL_PASSWORD"},
			TLS: TLSStartTLS, CAFile: caFile, Timeout: config.Duration(5 * time.Second)},
		From: "Libredi <edi@libredi.test>",
	}, be
}

// A mail sent over SMTP with STARTTLS, after a temporary failure, comes back through
// the IMAP poller with the same attachment.
func TestSMTPSendRoundTrip(t *testing.T) {
	cfg, be := startSMTP(t)
	be.failFirst.Store(1)
	a := &archive.Memory{}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("UNH+1+INVOIC'"))
	s, err := NewSender(cfg, env, a)
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = retry.Policy{MaxAttempts: 3, Initial: time.Millisecond, Max: time.Millisecond}
	id, err := s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Subject: "invoice", Text: "attached",
		Attachments: []Attachment{{Filename: "invoic.edi", ContentType: "application/edifact", Ref: ref}},
		MessageID:   "inv-1@libredi.test"})
	if err != nil || id != "inv-1@libredi.test" || len(be.messages) != 1 {
		t.Fatalf("got %q, %v, %d messages", id, err, len(be.messages))
	}

	icfg, _ := startIMAP(t, be.messages[0])
	icfg.AllowedSenders = []string{"edi@libredi.test"}
	p, err := NewPoller("loop", icfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 1 || got[0].Ref != ref || got[0].Filename != "invoic.edi" {
		t.Fatalf("got %+v, %v", got, err)
	}
}

func TestSMTPPermanentFailureIsNotRetried(t *testing.T) {
	cfg, _ := startSMTP(t)
	s, err := NewSender(cfg, env, &archive.Memory{})
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = retry.Policy{MaxAttempts: 3, Initial: time.Millisecond, Max: time.Millisecond}
	_, err = s.Send(t.Context(), Mail{To: []string{"x@unknown.test"}, Subject: "s"})
	var smtpErr *smtp.SMTPError
	if !errors.As(err, &smtpErr) || smtpErr.Code < 500 || !retry.IsPermanent(err) {
		t.Fatalf("got %v, want a permanent 5xx", err)
	}
}

func TestConfigValidation(t *testing.T) {
	pw := secret.Ref{Env: "MAIL_PASSWORD"}
	bad := []interface{ Validate() error }{
		IMAPConfig{Server: Server{Host: "h", User: "u", Password: pw}},                                               // no allowed sender
		IMAPConfig{Server: Server{Host: "h", User: "u", Password: pw, TLS: TLSNone}, AllowedSenders: []string{"@a"}}, // password in clear
		SMTPConfig{Server: Server{Host: "h"}, From: "not an address"},
		SMTPConfig{Server: Server{Host: "h", TLS: "maybe"}, From: "a@b.test"},
	}
	for _, c := range bad {
		if c.Validate() == nil {
			t.Errorf("%+v accepted", c)
		}
	}
	if !Allowed("Orders@Partner.Test", []string{"@partner.test"}) || Allowed("x@partner.test.evil", []string{"@partner.test"}) ||
		Allowed("x@evil.test", []string{"partner.test"}) {
		t.Error("Allowed")
	}
}

func TestIMAPRunStopsOnAFailedLogin(t *testing.T) {
	cfg, _ := startIMAP(t)
	p, err := NewPoller("mailbox-1", cfg, func(string) string { return "wrong" })
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	var reports int
	done := make(chan error, 1)
	go func() { done <- p.Run(t.Context(), time.Millisecond, func(error) { reports++ }) }()
	select {
	case err := <-done:
		if !retry.IsPermanent(err) || reports != 1 {
			t.Fatalf("got %v after %d reports", err, reports)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run kept logging in with a wrong password")
	}
}
