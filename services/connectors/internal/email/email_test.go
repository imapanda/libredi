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
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	gomessage "github.com/emersion/go-message"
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

// testMX is the authserv-id of the receiving mail server of the tests, which startIMAP
// configures and whose DMARC pass the mails of message and mime822 carry.
const testMX = "mx.libredi.test"

func dmarcPass(from string) string { return testMX + "; dmarc=pass header.from=" + domainOf(from) }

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
	h.Set("Authentication-Results", dmarcPass(from))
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
		AllowedSenders: []string{"@partner.test"}, AuthServID: testMX,
	}, user
}

// mime822 builds a mail from its MIME headers and body, with CRLF line ends, and the DMARC
// pass of the receiving server.
func mime822(from, id, headers, body string) []byte {
	return mailWith("Authentication-Results: "+dmarcPass(from)+"\n", from, id, headers, body)
}

// mailWith is mime822 with the given trace headers (each ending with a line feed) on top.
func mailWith(trace, from, id, headers, body string) []byte {
	m := trace + "From: " + from + "\nTo: edi@libredi.test\nSubject: orders\nMessage-ID: <" + id + ">\n" +
		"MIME-Version: 1.0\n" + headers + "\n\n" + body
	return []byte(strings.ReplaceAll(m, "\n", "\r\n"))
}

// multipartMixed joins parts (each its headers, a blank line and its body) into the body of a
// multipart/mixed mail, and gives the Content-Type header that goes with it.
func multipartMixed(parts ...string) (contentType, body string) {
	var b strings.Builder
	for _, part := range parts {
		b.WriteString("--b0undary\n" + part + "\n")
	}
	b.WriteString("--b0undary--\n")
	return `Content-Type: multipart/mixed; boundary="b0undary"`, b.String()
}

func mailboxCount(t *testing.T, u *imapmemserver.User, mailbox string) uint32 {
	t.Helper()
	st, err := u.Status(mailbox, &imap.StatusOptions{NumMessages: true})
	if err != nil {
		t.Fatal(err)
	}
	return *st.NumMessages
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
	p.Rejected = func(r Refusal) { rejected = append(rejected, r.Code+" "+r.From) }

	// The third mail, from an allowed sender whatever the case, holds no file: an error, not a
	// silent success.
	got, err := p.PollOnce(t.Context())
	if err == nil || !strings.Contains(err.Error(), "no file in the mail") {
		t.Fatalf("got %v, want the error of a mail without a file", err)
	}
	if len(got) != 1 || got[0].Filename != "orders.edi" || got[0].MessageID != "1@partner.test" || a.Len() != 1 {
		t.Fatalf("got %+v", got)
	}
	if len(rejected) != 1 || rejected[0] != RefusedSender+" intruder@evil.test" {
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

// Files are often not sent as attachments: as text with a name, inline with a file name, or
// with an EDI type and no name (#422). They are taken with their bytes as sent; the text of the
// mail and the pictures of its HTML body are not.
func TestIMAPPollTakesFilesSentInlineOrAsText(t *testing.T) {
	headers, body := multipartMixed(
		"Content-Type: text/plain; charset=us-ascii\n\nPlease find our orders.",
		"Content-Type: text/plain; charset=us-ascii; name=\"a.edi\"\n\nUNH+1+ORDERS'",
		"Content-Type: application/octet-stream\nContent-Disposition: inline; filename=\"b.edi\"\n\nUNH+2+ORDERS'",
		"Content-Type: application/EDIFACT\nContent-Disposition: inline\n\nUNH+3+ORDERS'",
		"Content-Type: image/png; name=\"logo.png\"\nContent-Disposition: inline; filename=\"logo.png\"\n"+
			"Content-ID: <logo@partner.test>\nContent-Transfer-Encoding: base64\n\niVBORw0KGgo=",
	)
	cfg, user := startIMAP(t,
		mime822("orders@partner.test", "1@partner.test", headers, body),
		// One part only, in ISO 8859-1 (UNOC): its bytes must not be converted.
		mime822("orders@partner.test", "2@partner.test",
			`Content-Type: text/plain; charset=iso-8859-1; name="c.edi"`, "UNH+4+ORDERS'NAD+BY+++Caf\xe9'"),
	)
	a := &archive.Memory{}
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = a, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	got, err := p.PollOnce(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, r := range got {
		rc, err := a.Get(t.Context(), r.Ref)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		files[r.Filename] = string(b)
	}
	want := map[string]string{"a.edi": "UNH+1+ORDERS'", "b.edi": "UNH+2+ORDERS'", "part-3.edi": "UNH+3+ORDERS'",
		"c.edi": "UNH+4+ORDERS'NAD+BY+++Caf\xe9'"}
	if len(got) != len(want) || len(files) != len(want) {
		t.Fatalf("got %d files %q, want %q", len(got), files, want)
	}
	for name, content := range want {
		if files[name] != content {
			t.Errorf("file %q: got %q, want %q", name, files[name], content)
		}
	}
	if n := unseen(t, user, "INBOX"); n != 0 {
		t.Fatalf("%d messages left unseen", n)
	}
}

// A mail with no file goes to the error mailbox, with an error for the logs, instead of being
// marked as done without a message (#422). So does a mail with a part that cannot be decoded, or
// with too many files, and such a mail delivers none of its files.
func TestIMAPPollSendsMailsItCannotTakeToTheErrorMailbox(t *testing.T) {
	headers, body := multipartMixed(
		"Content-Type: text/html; charset=utf-8\n\n<p>Orders follow.</p><img src=\"cid:logo@partner.test\">",
		"Content-Type: image/png\nContent-Disposition: inline; filename=\"logo.png\"\n"+
			"Content-ID: <logo@partner.test>\nContent-Transfer-Encoding: base64\n\niVBORw0KGgo=",
	)
	// The charset error of an unknown charset would hide the encoding error.
	undecodable, undecodableBody := multipartMixed(
		"Content-Type: application/octet-stream\nContent-Disposition: attachment; filename=\"good.edi\"\n\nUNH+1+ORDERS'",
		"Content-Type: text/plain; charset=iso-8859-1; name=\"bad.edi\"\nContent-Transfer-Encoding: x-uuencode\n\nbegin 644",
	)
	many := make([]string, maxFilesPerMail+1)
	for i := range many {
		many[i] = fmt.Sprintf("Content-Type: text/plain; name=\"%d.edi\"\n\nUNH+%d+ORDERS'", i, i)
	}
	tooMany, tooManyBody := multipartMixed(many...)
	cfg, user := startIMAP(t,
		mime822("orders@partner.test", "1@partner.test", "Content-Type: text/plain; charset=us-ascii", "UNH+1+ORDERS'"),
		mime822("orders@partner.test", "2@partner.test", headers, body),
		mime822("orders@partner.test", "3@partner.test", undecodable, undecodableBody),
		mime822("orders@partner.test", "4@partner.test", tooMany, tooManyBody),
		mime822("orders@partner.test", "5@partner.test", nestedHeader, nested(2000)),
	)
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error {
		t.Error("nothing should be delivered")
		return nil
	}
	setAside, polled := 0, []bool{}
	p.SetAside = func() { setAside++ }
	p.Polled = func(clean bool) { polled = append(polled, clean) }
	got, err := p.PollOnce(t.Context())
	if len(got) != 0 || err == nil {
		t.Fatalf("got %+v, %v", got, err)
	}
	for _, want := range []string{"no file in the mail", `unknown transfer encoding "x-uuencode"`,
		"101 files in the mail, over the limit of 100", "parts nested more than 20 deep", "moved to Errors"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the error does not say %q: %v", want, err)
		}
	}
	if n := mailboxCount(t, user, "Errors"); n != 5 {
		t.Fatalf("%d messages in Errors, want 5", n)
	}
	if n := mailboxCount(t, user, "INBOX"); n != 0 {
		t.Fatalf("%d messages left in INBOX", n)
	}
	// Each is told of, for the alert on files set aside; the mailbox was read to its end, with errors,
	// then without any.
	if setAside != 5 || !slices.Equal(polled, []bool{false}) {
		t.Fatalf("%d told of, polls %v; want 5, and one that is not clean", setAside, polled)
	}
	if _, err := p.PollOnce(t.Context()); err != nil || !slices.Equal(polled, []bool{false, true}) {
		t.Fatalf("the next poll: %v, %v", polled, err)
	}
}

const nestedHeader = "Content-Type: multipart/mixed; boundary=b1"

// nested is the body of a mail of multiparts one inside the other, depth of them with the mail's
// own (nestedHeader), the deepest holding one file.
func nested(depth int) string {
	var b strings.Builder
	for i := 1; i < depth; i++ {
		fmt.Fprintf(&b, "--b%d\nContent-Type: multipart/mixed; boundary=b%d\n\n", i, i+1)
	}
	fmt.Fprintf(&b, "--b%d\nContent-Type: application/edifact\n\nUNH+1+ORDERS'\n", depth)
	for i := depth; i > 0; i-- {
		fmt.Fprintf(&b, "--b%d--\n", i)
	}
	return b.String()
}

// anyHeader agrees to every mail, where the sender is not what is tested.
func anyHeader(gomail.Header) error { return nil }

// A mail whose parts are nested up to maxNesting is read; one part deeper, it is refused.
func TestReadMailBoundsTheNestingOfParts(t *testing.T) {
	mail := func(depth int) io.Reader {
		return strings.NewReader(strings.ReplaceAll("From: orders@partner.test\nMIME-Version: 1.0\n"+nestedHeader+"\n\n"+nested(depth), "\n", "\r\n"))
	}
	if files, n, err := readMail(t.Context(), mail(maxNesting), anyHeader, &archive.Memory{}); n != 1 || len(files) != 1 || err != nil {
		t.Fatalf("%d parts deep: %d files, %v; want its file", maxNesting, n, err)
	}
	if _, _, err := readMail(t.Context(), mail(maxNesting+1), anyHeader, &archive.Memory{}); !errors.Is(err, errNesting) {
		t.Fatalf("%d parts deep: %v; want %v", maxNesting+1, err, errNesting)
	}
}

func TestFilePart(t *testing.T) {
	for _, c := range []struct {
		headers string
		name    string
		ok      bool
	}{
		{"Content-Type: application/pdf\nContent-Disposition: attachment; filename=\"x.pdf\"", "x.pdf", true},
		{"Content-Type: text/plain\nContent-Disposition: attachment", "", true},
		{"Content-Type: application/octet-stream", "", true},
		{"Content-Type: application/edi-x12\nContent-Disposition: inline", "", true},
		{"Content-Type: Application/EDIFACT; name=\"o.edi\"", "o.edi", true},
		{"Content-Type: text/plain; name=\"o.edi\"", "o.edi", true},
		{"Content-Type: text/csv\nContent-Disposition: inline; filename=\"o.csv\"", "o.csv", true},
		{"Content-Type: image/png\nContent-Disposition: attachment; filename=\"scan.png\"\nContent-ID: <s@x>", "scan.png", true},
		{"Content-Type: text/plain; charset=utf-8", "", false},
		// The signature of a signed mail, which says nothing of its files.
		{"Content-Type: application/pkcs7-signature; name=\"smime.p7s\"\nContent-Disposition: attachment; filename=\"smime.p7s\"", "", false},
		{"Content-Type: application/pgp-signature; name=\"signature.asc\"", "", false},
		// Taken as they are, not opened: a mail attached to the mail, an archive of files.
		{"Content-Type: message/rfc822", "", true},
		{"Content-Type: application/zip; name=\"orders.zip\"", "orders.zip", true},
		{"Content-Type: text/html", "", false},
		{"Content-Type: application/pdf\nContent-Disposition: inline", "", false},
		{"Content-Type: image/png; name=\"logo.png\"\nContent-Disposition: inline\nContent-ID: <l@x>", "", false},
		// Nor one without a disposition, which some programs leave out.
		{"Content-Type: image/png; name=\"logo.png\"\nContent-ID: <l@x>", "", false},
		{"Content-Type: image/png; name=\"scan.png\"", "scan.png", true},
		// A disposition that does not parse gives no name: text without a name is not a file.
		{"Content-Type: text/plain\nContent-Disposition: inline; filename=\"a b\"; broken", "", false},
		{"Content-Type: application/octet-stream\nContent-Disposition: attachment; broken", "", true},
	} {
		e, err := gomessage.Read(bytes.NewReader(mime822("a@partner.test", "1@x", c.headers, "body")))
		if err != nil {
			t.Fatal(err)
		}
		if name, ok := filePart(e.Header); name != c.name || ok != c.ok {
			t.Errorf("%q: got %q, %v, want %q, %v", c.headers, name, ok, c.name, c.ok)
		}
	}
}

// A file the intake refuses for good sends its mail to the error mailbox, after the other files
// of the mail, and its error does not stop the poller (#477).
func TestIMAPPollSendsAMailWithARefusedFileToTheErrorMailbox(t *testing.T) {
	cfg, user := startIMAP(t,
		message(t, "orders@partner.test", "1@partner.test", map[string]string{"big.edi": "UNH+1", "ok.edi": "UNH+2"}),
		message(t, "orders@partner.test", "2@partner.test", map[string]string{"next.edi": "UNH+3"}),
	)
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(_ context.Context, r Received) error {
		if r.Filename == "big.edi" {
			return fmt.Errorf("%w: %w", ErrRefused, retry.Permanent(errors.New("intake answered 413")))
		}
		return nil
	}
	got, err := p.PollOnce(t.Context())
	if err == nil || retry.IsPermanent(err) || !strings.Contains(err.Error(), "intake answered 413") ||
		!strings.Contains(err.Error(), "1 of the files refused for good; moved to Errors") {
		t.Fatalf("got %v, want the refusal, not permanent", err)
	}
	names := map[string]bool{}
	for _, r := range got {
		names[r.Filename] = true
	}
	if len(got) != 2 || !names["ok.edi"] || !names["next.edi"] {
		t.Fatalf("got %+v, want ok.edi and next.edi", got)
	}
	if n := mailboxCount(t, user, "Errors"); n != 1 {
		t.Fatalf("%d messages in Errors, want 1", n)
	}
	if n := unseen(t, user, "INBOX"); n != 0 {
		t.Fatalf("%d messages left unseen", n)
	}

	var c refusedFile
	if !errors.As(err, &c) || c.Code() != "FILE_REFUSED" {
		t.Fatalf("no FILE_REFUSED code for the logs in %v", err)
	}

	// Run goes on after it: a mail that arrives after the refusal is polled.
	cfg2, user2 := startIMAP(t, message(t, "orders@partner.test", "3@partner.test", map[string]string{"big.edi": "UNH+4"}))
	p2, err := NewPoller("mailbox-2", cfg2, env)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	later := message(t, "orders@partner.test", "4@partner.test", map[string]string{"later.edi": "UNH+5"})
	p2.Archive, p2.Leases, p2.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p2.Deliver = func(ctx context.Context, r Received) error {
		if r.Filename == "later.edi" {
			cancel()
		}
		return p.Deliver(ctx, r)
	}
	reported := 0
	err = p2.Run(ctx, 10*time.Millisecond, func(err error) {
		if reported++; reported == 1 {
			if _, err := user2.Append("INBOX", literal{bytes.NewReader(later)}, &imap.AppendOptions{}); err != nil {
				t.Error(err)
			}
		}
	})
	if err != nil || reported != 1 || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		t.Fatalf("Run returned %v after %d errors (%v): the later mail was not polled", err, reported, ctx.Err())
	}
}

// A refusal, then a temporary error in the same mail: the mail stays for the next poll, and the
// error says both, the refusal with its code (review).
func TestIMAPSaysARefusalThatAnotherErrorFollows(t *testing.T) {
	cfg, user := startIMAP(t,
		message(t, "orders@partner.test", "1@partner.test", map[string]string{"a.edi": "UNH+1", "b.edi": "UNH+2"}))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	// The first file offered is refused, the second fails for now, in whichever order the mail
	// holds them.
	offered := 0
	p.Deliver = func(context.Context, Received) error {
		if offered++; offered == 1 {
			return fmt.Errorf("%w: %w", ErrRefused, retry.Permanent(errors.New("intake answered 413")))
		}
		return errors.New("intake answered 503")
	}
	_, err = p.PollOnce(t.Context())
	if err == nil || !strings.Contains(err.Error(), "intake answered 413") || !strings.Contains(err.Error(), "intake answered 503") {
		t.Fatalf("got %v, want the refusal and the later error", err)
	}
	var c refusedFile
	if !errors.As(err, &c) || c.Code() != "FILE_REFUSED" {
		t.Fatalf("no FILE_REFUSED code in %v", err)
	}
	if n := unseen(t, user, "INBOX"); n != 1 {
		t.Fatalf("%d messages unseen, want the mail left for the next poll", n)
	}
	if n := mailboxCount(t, user, "Errors"); n != 0 {
		t.Fatalf("%d messages in Errors, want none yet", n)
	}
}

// A permanent refusal that is not the file's (a token the api refuses) leaves the mail where it
// is, for when the endpoint is fixed: the poller reports it at each poll and goes on, as an error
// of one mail never stops its source.
func TestIMAPLeavesTheMailOnARefusalOfTheEndpoint(t *testing.T) {
	cfg, user := startIMAP(t, message(t, "orders@partner.test", "1@partner.test", map[string]string{"a.edi": "UNH+1"}))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return retry.Permanent(errors.New("intake answered 401")) }
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	reported := 0
	err = p.Run(ctx, 10*time.Millisecond, func(err error) {
		if !strings.Contains(err.Error(), "intake answered 401") {
			t.Errorf("reported %v, want the refusal", err)
		}
		if reported++; reported == 3 {
			cancel()
		}
	})
	if err != nil || reported < 3 {
		t.Fatalf("Run returned %v after %d reports, want it to go on reporting", err, reported)
	}
	if n := unseen(t, user, "INBOX"); n != 1 {
		t.Fatalf("%d messages unseen, want 1", n)
	}
	if n := mailboxCount(t, user, "Errors"); n != 0 {
		t.Fatalf("%d messages in Errors, want none: the mail is not the cause", n)
	}
}

// By default, a mail is taken only with the DMARC pass of the receiving server for its From
// domain: a mail from an allowed address without it goes to the error mailbox, with the reason.
func TestIMAPRequiresADMARCPassByDefault(t *testing.T) {
	attachment := "Content-Type: application/octet-stream\nContent-Disposition: attachment; filename=\"o.edi\""
	from := "orders@partner.test"
	cfg, user := startIMAP(t,
		mailWith("", from, "1@partner.test", attachment, "UNH+1+ORDERS'"), // no verdict at all
		mailWith("Authentication-Results: mx.evil.test; dmarc=pass header.from=partner.test\n", from, "2@partner.test",
			attachment, "UNH+2+ORDERS'"), // the verdict of another server
		mailWith("Authentication-Results: "+testMX+"; dmarc=fail header.from=partner.test\n", from, "3@partner.test",
			attachment, "UNH+3+ORDERS'"), // a failed DMARC check
		mailWith("Authentication-Results: "+testMX+"; dkim=pass header.d=partner.test\n", from, "4@partner.test",
			attachment, "UNH+4+ORDERS'"), // DKIM only, while DMARC is required
		mailWith("Authentication-Results: "+testMX+"; dmarc=pass header.from=partner.test\n", "orders@other.test",
			"5@other.test", attachment, "UNH+5+ORDERS'"), // an allowed sender, with the pass of another domain
		mime822(from, "6@partner.test", attachment, "UNH+6+ORDERS'"), // genuine
		// A second From header: the verdict and the allow-list could be about different ones.
		mailWith("Authentication-Results: "+dmarcPass(from)+"\nFrom: other@partner.test\n", from, "8@partner.test",
			attachment, "UNH+8+ORDERS'"),
	)
	cfg.AllowedSenders = []string{"@partner.test", "@other.test"}
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	if cfg.RequireAuthentication != "" || cfg.Authentication() != AuthDMARC {
		t.Fatalf("the test needs the default, got %q", cfg.RequireAuthentication)
	}
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var rejected []string
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(r Refusal) { rejected = append(rejected, r.Code+" "+r.Reason+" "+r.MessageID) }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 1 || got[0].MessageID != "6@partner.test" {
		t.Fatalf("got %+v, %v", got, err)
	}
	want := []string{RefusedAuthentication + " no_verdict 1@partner.test", RefusedAuthentication + " other_server 2@partner.test",
		RefusedAuthentication + " result_fail 3@partner.test", RefusedAuthentication + " not_checked 4@partner.test",
		RefusedAuthentication + " other_domain 5@other.test", RefusedAuthentication + " several_senders 8@partner.test"}
	if strings.Join(rejected, ",") != strings.Join(want, ",") {
		t.Fatalf("rejected %v, want %v", rejected, want)
	}
	if n := mailboxCount(t, user, "Errors"); n != 6 {
		t.Fatalf("%d messages in Errors, want the 6 not authenticated", n)
	}
	if n := unseen(t, user, "INBOX"); n != 0 {
		t.Fatalf("%d messages left unseen", n)
	}

	// The opt-out takes the From header as it is.
	cfg2, _ := startIMAP(t, mailWith("", from, "7@partner.test", attachment, "UNH+7+ORDERS'"))
	cfg2.RequireAuthentication, cfg2.AuthServID = AuthNone, ""
	p2, err := NewPoller("mailbox-2", cfg2, env)
	if err != nil {
		t.Fatal(err)
	}
	p2.Archive, p2.Leases, p2.Owner, p2.Deliver = &archive.Memory{}, &lease.Memory{}, "r1", p.Deliver
	if got, err := p2.PollOnce(t.Context()); err != nil || len(got) != 1 {
		t.Fatalf("with none: got %+v, %v", got, err)
	}
}

type smtpBackend struct {
	mu        sync.Mutex
	messages  [][]byte
	failFirst atomic.Int32
	anonymous bool // accept mail without AUTH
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
	if !s.authed && !s.b.anonymous {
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

	// The receiving server of the partner would add its verdict on top.
	icfg, _ := startIMAP(t, append([]byte("Authentication-Results: "+dmarcPass("edi@libredi.test")+"\r\n"), be.messages[0]...))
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

// quitDropper closes a connection when the client sends QUIT, without the 221 answer: a relay
// that resets the connection, or times out, after it accepted the mail.
type quitDropper struct{ net.Listener }

func (l quitDropper) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return quitConn{c}, nil
}

type quitConn struct{ net.Conn }

func (c quitConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if bytes.HasPrefix(b[:n], []byte("QUIT")) {
		_ = c.Conn.Close()
		return 0, io.EOF
	}
	return n, err
}

// Once the relay accepted the mail, a failed QUIT must not send it again (#423).
func TestSMTPAcceptedMailIsNotSentAgainWhenQuitFails(t *testing.T) {
	be := &smtpBackend{anonymous: true}
	srv := smtp.NewServer(be)
	srv.Domain = "localhost"
	ln, port := listen(t, nil)
	go func() { _ = srv.Serve(quitDropper{ln}) }()
	cfg := SMTPConfig{Server: Server{Host: "127.0.0.1", Port: port, TLS: TLSNone}, From: "Libredi <edi@libredi.test>"}
	s, err := NewSender(cfg, env, &archive.Memory{})
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = retry.Policy{MaxAttempts: 3, Initial: time.Millisecond, Max: time.Millisecond}
	if _, err := s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Subject: "invoice",
		Text: "attached", MessageID: "inv-2@libredi.test"}); err != nil {
		t.Fatalf("a mail the relay accepted failed on QUIT: %v", err)
	}
	be.mu.Lock()
	defer be.mu.Unlock()
	if len(be.messages) != 1 {
		t.Fatalf("the relay received the mail %d times, want once", len(be.messages))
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
	server := Server{Host: "h", User: "u", Password: pw}
	bad := []interface{ Validate() error }{
		IMAPConfig{Server: server, AuthServID: testMX}, // no allowed sender
		IMAPConfig{Server: Server{Host: "h", User: "u", Password: pw, TLS: TLSNone}, AllowedSenders: []string{"@a"}, AuthServID: testMX}, // password in clear
		IMAPConfig{Server: server, AllowedSenders: []string{"@a"}, AuthServID: testMX, RequireAuthentication: "spf"},                     // no such check
		IMAPConfig{Server: server, AllowedSenders: []string{"@a"}, AuthServID: testMX, RequireAuthentication: "DMARC"},                   // in lower case only
		SMTPConfig{Server: Server{Host: "h"}, From: "not an address"},
		SMTPConfig{Server: Server{Host: "h", TLS: "maybe"}, From: "a@b.test"},
	}
	for _, c := range bad {
		if c.Validate() == nil {
			t.Errorf("%+v accepted", c)
		}
	}
	for _, c := range []IMAPConfig{
		{Server: server, AllowedSenders: []string{"@a"}, AuthServID: testMX},
		{Server: server, AllowedSenders: []string{"@a"}, AuthServID: testMX, RequireAuthentication: AuthDKIM},
		{Server: server, AllowedSenders: []string{"@a"}, RequireAuthentication: AuthNone}, // the explicit opt-out
	} {
		if err := c.Validate(); err != nil {
			t.Errorf("%+v refused: %v", c, err)
		}
	}
	// Without authServId, the file loads (Validate) but the mailbox stays off (SenderCheck).
	for _, c := range []IMAPConfig{
		{Server: server, AllowedSenders: []string{"@a"}},
		{Server: server, AllowedSenders: []string{"@a"}, RequireAuthentication: AuthDKIM},
		// Blank is missing (review): it would match no header and keep the endpoint on.
		{Server: server, AllowedSenders: []string{"@a"}, AuthServID: "  "},
	} {
		if err := c.Validate(); err != nil {
			t.Errorf("%+v refused: %v", c, err)
		}
		if err := c.SenderCheck(); err == nil || !strings.Contains(err.Error(), "authServId is required") ||
			!strings.Contains(err.Error(), "requireAuthentication: none") {
			t.Errorf("%+v: the error does not say what to set: %v", c, err)
		}
	}
	if err := (IMAPConfig{Server: server, AllowedSenders: []string{"@a"}, RequireAuthentication: AuthNone}).SenderCheck(); err != nil {
		t.Errorf("none needs no authServId: %v", err)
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
