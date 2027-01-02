package email

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	gomail "github.com/emersion/go-message/mail"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/guard"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func TestAuthenticated(t *testing.T) {
	const mx = "mx.libredi.test"
	cases := []struct {
		name    string
		headers []string
		domain  string
		method  string
		want    bool
	}{
		{"dkim pass", []string{mx + "; dkim=pass header.d=partner.test header.s=s1"}, "partner.test", AuthDKIM, true},
		{"dkim parent domain", []string{mx + "; dkim=pass header.d=partner.test"}, "mail.partner.test", AuthDKIM, true},
		{"dkim header.i is the signer's choice", []string{mx + "; dkim=pass header.d=evil.test header.i=@partner.test"}, "partner.test", AuthDKIM, false},
		{"dkim header.i alone", []string{mx + "; dkim=pass header.i=@partner.test"}, "partner.test", AuthDKIM, false},
		{"dkim top-level domain", []string{mx + "; dkim=pass header.d=test"}, "partner.test", AuthDKIM, false},
		{"a verdict quoted in the sender's address", []string{mx + `; spf=pass smtp.mailfrom="x;dmarc=pass header.from=partner.test x"@evil.test; dmarc=fail header.from=partner.test`}, "partner.test", AuthDMARC, false},
		{"a verdict in an escaped quote", []string{mx + `; spf=pass smtp.mailfrom="x\";dmarc=pass header.from=partner.test"@evil.test`}, "partner.test", AuthDMARC, false},
		{"a verdict in a nested comment", []string{mx + "; dmarc=fail (a (b) ; dmarc=pass header.from=partner.test) header.from=partner.test"}, "partner.test", AuthDMARC, false},
		{"a quoted header.from", []string{mx + `; dmarc=pass header.from="partner.test"`}, "partner.test", AuthDMARC, true},
		{"after a quoted string with a semicolon", []string{mx + `; spf=pass smtp.mailfrom="a;b"@partner.test; dmarc=pass header.from=partner.test`}, "partner.test", AuthDMARC, true},
		{"dkim other domain", []string{mx + "; dkim=pass header.d=evil.test"}, "partner.test", AuthDKIM, false},
		{"dkim suffix trick", []string{mx + "; dkim=pass header.d=rtner.test"}, "partner.test", AuthDKIM, false},
		{"dkim fail", []string{mx + "; dkim=fail header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"forged by the sender", []string{"mx.evil.test; dkim=pass header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"another server above ours", []string{"mx.evil.test; dkim=pass header.d=partner.test", mx + "; dkim=pass header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"forged with our id below our fail", []string{mx + "; dkim=fail header.d=partner.test", mx + "; dkim=pass header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"our pass above another of our id", []string{mx + "; dkim=pass header.d=partner.test", mx + "; dkim=fail header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"our pass above another server's", []string{mx + "; dkim=pass header.d=partner.test", "mx.other.test; dkim=fail header.d=partner.test"}, "partner.test", AuthDKIM, true},
		{"dmarc pass with comment", []string{mx + " 1; spf=pass smtp.mailfrom=partner.test; dmarc=pass (p=reject dis=none) header.from=Partner.Test"}, "partner.test", AuthDMARC, true},
		{"dmarc other domain", []string{mx + "; dmarc=pass header.from=evil.test"}, "partner.test", AuthDMARC, false},
		{"dkim does not satisfy dmarc", []string{mx + "; dkim=pass header.d=partner.test"}, "partner.test", AuthDMARC, false},
		{"no header", nil, "partner.test", AuthDKIM, false},
		// From the review: forms RFC 8601 allows, and forms that must fail closed.
		{"white space around =", []string{mx + "; dkim = pass header.d = partner.test"}, "partner.test", AuthDKIM, true},
		{"dmarc with = apart", []string{mx + "; dmarc= pass header.from =partner.test"}, "partner.test", AuthDMARC, true},
		{"a folded header", []string{mx + ";\r\n dkim=pass\r\n\theader.d=partner.test"}, "partner.test", AuthDKIM, true},
		{"a method version", []string{mx + "; dkim/1=pass header.d=partner.test"}, "partner.test", AuthDKIM, true},
		{"in upper case", []string{strings.ToUpper(mx) + "; DKIM=PASS HEADER.D=PARTNER.TEST"}, "partner.test", AuthDKIM, true},
		{"a signature ending with = before header.d", []string{mx + "; dkim=pass header.b=abc= header.d=partner.test"}, "partner.test", AuthDKIM, true},
		{"no authserv-id", []string{"; dkim=pass header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"an unterminated quote", []string{mx + `; spf=pass smtp.mailfrom="x; dkim=pass header.d=partner.test`}, "partner.test", AuthDKIM, false},
		{"an unterminated comment", []string{mx + "; dkim=fail (x; dkim=pass header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"a no-break space is no white space", []string{mx + ";\u00a0dkim=pass header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"a fail and a pass for the same domain", []string{mx + "; dmarc=fail header.from=partner.test; dmarc=pass header.from=partner.test"}, "partner.test", AuthDMARC, false},
		{"a pass, then a fail let in for the same domain", []string{mx + "; dkim=pass header.d=partner.test; dkim=fail header.d=partner.test"}, "partner.test", AuthDKIM, false},
		{"a pass, and a fail of another signer", []string{mx + "; dkim=pass header.d=partner.test; dkim=fail header.d=esp.example"}, "partner.test", AuthDKIM, true},
	}
	for _, c := range cases {
		if got := Authenticated(resultFields(c.headers...), c.domain, mx, c.method); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func resultFields(values ...string) []Field {
	var fields []Field
	for _, v := range values {
		fields = append(fields, Field{"Authentication-Results", v})
	}
	return fields
}

// #662: a receiving server may write one header per check, one on top of the other (RFC 8601,
// section 2.2), as OpenDKIM and OpenDMARC behind Postfix do. The block at the top counts, whatever
// else the filters write between them, down to another server's header or the next Received. A
// header of our id below, or the same check twice, is refused: a sender may have written it.
func TestAuthenticatedReadsOneHeaderPerCheck(t *testing.T) {
	const mx, ar = "mx.libredi.test", "Authentication-Results"
	dmarc := Field{ar, mx + "; dmarc=pass (p=none dis=none) header.from=partner.test"}
	dkim := Field{ar, mx + "; dkim=pass (2048-bit key) header.d=partner.test header.i=@partner.test"}
	spf := Field{"authentication-results", mx + "; spf=pass smtp.mailfrom=partner.test"}
	relay := Field{ar, "relay.partner.test; dkim=pass header.d=partner.test"}
	received := Field{"Received", "from smtp.partner.test by mx.libredi.test"}
	filter := Field{"DKIM-Filter", "OpenDKIM Filter v2.11.0 mx.libredi.test"}
	for _, c := range []struct {
		name        string
		fields      []Field
		dmarc, dkim bool
	}{
		{"dmarc above dkim", []Field{dmarc, dkim, received}, true, true},
		{"dkim above dmarc", []Field{dkim, dmarc, received}, true, true},
		{"three checks, and other fields between", []Field{{"Return-Path", "<orders@partner.test>"}, received, dmarc, spf, filter, dkim, received}, true, true},
		{"another server's below ours", []Field{dmarc, dkim, relay, received}, true, true},
		{"another server's above ours", []Field{relay, dmarc, dkim}, false, false},
		{"ours below the next Received", []Field{dmarc, received, dkim}, false, false},
		{"ours below another server's", []Field{dmarc, relay, dkim}, false, false},
		{"a check that failed, in its own header", []Field{{ar, mx + "; dmarc=fail header.from=partner.test"}, dkim}, false, true},
		{"a check twice, both passing", []Field{dmarc, dkim, dkim}, true, false},
		{"a check our server did not pass, then a pass for it", []Field{dmarc, {ar, mx + "; dkim=none"}, dkim}, true, false},
		{"none of ours", []Field{received, filter}, false, false},
	} {
		if got := Authenticated(c.fields, "partner.test", mx, AuthDMARC); got != c.dmarc {
			t.Errorf("%s: dmarc %v, want %v", c.name, got, c.dmarc)
		}
		if got := Authenticated(c.fields, "partner.test", mx, AuthDKIM); got != c.dkim {
			t.Errorf("%s: dkim %v, want %v", c.name, got, c.dkim)
		}
	}
}

// The same over IMAP: a genuine mail with a header per check is taken.
func TestIMAPTakesAMailWithOneHeaderPerCheck(t *testing.T) {
	cfg, _ := startIMAP(t, signedMessage(t, "orders@partner.test", "1@partner.test",
		[]string{"mx.libredi.test; dmarc=pass header.from=partner.test", "mx.libredi.test; dkim=pass header.d=partner.test"}, "genuine"))
	cfg.RequireAuthentication, cfg.AuthServID = "", "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(reason, _, _ string) { t.Errorf("refused: %s", reason) }
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 1 {
		t.Fatalf("got %+v, %v", got, err)
	}
}

// Two mails that hold the same file, neither with a Message-ID: the place of each in the mailbox
// tells them apart, as their Message-ID would (#579).
func TestIMAPNamesEachMailItTakesAFileFrom(t *testing.T) {
	verdict := []string{"mx.libredi.test; dmarc=pass header.from=partner.test"}
	strip := func(raw []byte) []byte {
		return regexp.MustCompile(`(?m)^Message-Id:.*\r\n`).ReplaceAll(raw, nil)
	}
	cfg, _ := startIMAP(t,
		strip(signedMessage(t, "orders@partner.test", "gone@partner.test", verdict, "same")),
		strip(signedMessage(t, "orders@partner.test", "gone@partner.test", verdict, "same")),
		signedMessage(t, "orders@partner.test", "3@partner.test", verdict, "same"))
	cfg.RequireAuthentication, cfg.AuthServID = "", "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 3 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if got[0].MessageID != "" || got[1].MessageID != "" || got[2].MailID != "3@partner.test" {
		t.Fatalf("got %+v", got)
	}
	if got[0].MailID == "" || got[0].MailID == got[1].MailID {
		t.Fatalf("the two mails are named %q and %q", got[0].MailID, got[1].MailID)
	}
}

// signedMessage is a mail with Authentication-Results headers and one attachment.
func signedMessage(t *testing.T, from, id string, results []string, content string) []byte {
	t.Helper()
	var h gomail.Header
	for _, r := range results {
		h.Add("Authentication-Results", r)
	}
	h.SetAddressList("From", []*gomail.Address{{Address: from}})
	h.SetMessageID(id)
	h.SetSubject("orders")
	var buf bytes.Buffer
	w, err := gomail.CreateWriter(&buf, h)
	if err != nil {
		t.Fatal(err)
	}
	var ah gomail.AttachmentHeader
	ah.SetFilename("orders.edi")
	aw, _ := w.CreateAttachment(ah)
	_, _ = io.WriteString(aw, content)
	_ = aw.Close()
	_ = w.Close()
	return buf.Bytes()
}

func TestIMAPRequiresTheReceivingServersVerdict(t *testing.T) {
	cfg, _ := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", []string{"mx.evil.test; dkim=pass header.d=partner.test"}, "forged"),
		signedMessage(t, "orders@partner.test", "2@partner.test", []string{"mx.libredi.test; dkim=pass header.d=partner.test"}, "genuine"),
	)
	cfg.RequireAuthentication, cfg.AuthServID = AuthDKIM, "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var rejected []string
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(_, _, id string) { rejected = append(rejected, id) }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 1 || got[0].MessageID != "2@partner.test" {
		t.Fatalf("got %+v, %v", got, err)
	}
	if len(rejected) != 1 || !strings.Contains(rejected[0], "1@partner.test") {
		t.Fatalf("rejected %v", rejected)
	}
	cfg.AuthServID = ""
	if cfg.Validate() != nil || cfg.SenderCheck() == nil {
		t.Fatal("requireAuthentication without authServId: the file must load, the mailbox must stay off")
	}
	if _, err := NewPoller("mailbox-1", cfg, env); err == nil {
		t.Fatal("a poller without authServId was made")
	}
}

func TestIMAPMovesOversizedMessagesToTheErrorMailbox(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "1@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("x", 4096)))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox, cfg.MaxMessageSize = "Errors", 1024
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { t.Error("delivered"); return nil }
	if _, err := p.PollOnce(t.Context()); err == nil || !strings.Contains(err.Error(), "over the 1024 limit") {
		t.Fatalf("got %v", err)
	}
	for mailbox, want := range map[string]uint32{"INBOX": 0, "Errors": 1} {
		st, err := user.Status(mailbox, &imap.StatusOptions{NumMessages: true})
		if err != nil || *st.NumMessages != want {
			t.Fatalf("%s holds %v messages (%v), want %d", mailbox, st, err, want)
		}
	}
}

// raw builds a message with its header lines in exactly the given order, top first.
func raw(from, id string, headerLines ...string) []byte {
	return []byte(strings.Join(headerLines, "\r\n") + "\r\n" +
		"From: " + from + "\r\nMessage-Id: <" + id + ">\r\nSubject: orders\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: multipart/mixed; boundary=b\r\n\r\n" +
		"--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=orders.edi\r\n\r\nUNH+1+ORDERS'\r\n--b--\r\n")
}

// A sender's Authentication-Results with the receiving server's id, below the server's
// own, never counts.
func TestIMAPTrustsOnlyTheTopmostAuthenticationResults(t *testing.T) {
	const mx = "mx.libredi.test"
	cfg, _ := startIMAP(t,
		raw("orders@partner.test", "1@partner.test",
			"Authentication-Results: "+mx+"; dkim=fail header.d=partner.test",
			"Authentication-Results: "+mx+"; dkim=pass header.d=partner.test"), // forged by the sender
		raw("orders@partner.test", "2@partner.test",
			"Authentication-Results: "+mx+"; dkim=pass header.d=partner.test",
			"Authentication-Results: mx.other.test; dkim=fail header.d=partner.test"), // another server's below
		raw("orders@partner.test", "3@partner.test",
			"Authentication-Results: "+mx+"; dkim=pass header.d=partner.test",
			"Authentication-Results: "+mx+"; dkim=fail header.d=partner.test"), // our id twice: not stripped
	)
	cfg.RequireAuthentication, cfg.AuthServID = AuthDKIM, mx
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var rejected []string
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(_, _, id string) { rejected = append(rejected, id) }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 1 || got[0].MessageID != "2@partner.test" {
		t.Fatalf("got %+v, %v", got, err)
	}
	if len(rejected) != 2 || !strings.Contains(rejected[0], "1@partner.test") || !strings.Contains(rejected[1], "3@partner.test") {
		t.Fatalf("rejected %v", rejected)
	}
}

// An attachment over the endpoint's maximum (the archive it writes through) sends the message
// to the error mailbox and is reported once, instead of failing at every poll. The rest of the
// message is not read: the connection is closed, and the next one moves the message.
func TestIMAPMovesAMessageWithAnAttachmentOverTheMaximumToTheErrorMailbox(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "2@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("x", 4096)))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var reported []string
	p.Archive, p.Leases, p.Owner = archive.Limit(&archive.Memory{}, 1024), &lease.Memory{}, "r1"
	p.TooLarge = func(what string, _ int64) { reported = append(reported, what) }
	p.Deliver = func(context.Context, Received) error { t.Error("delivered"); return nil }
	if _, err := p.PollOnce(t.Context()); !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("got %v, want the attachment over the limit", err)
	}
	if len(reported) != 1 {
		t.Fatalf("reported %v, want the attachment once", reported)
	}
	for mailbox, want := range map[string]uint32{"INBOX": 0, "Errors": 1} {
		st, err := user.Status(mailbox, &imap.StatusOptions{NumMessages: true})
		if err != nil || *st.NumMessages != want {
			t.Fatalf("%s holds %v messages (%v), want %d", mailbox, st, err, want)
		}
	}
	if _, err := p.PollOnce(t.Context()); err != nil {
		t.Fatalf("the next poll: %v; want nothing left to take", err)
	}
}

// When the intake asks to wait (a partner's quota), the poll stops at that message; a delivery
// refused for good sends its message to the error mailbox instead of stopping the poller.
func TestIMAPWaitsWhenTheIntakeAsksAndSetsAsideARefusal(t *testing.T) {
	cfg, user := startIMAP(t,
		signedMessage(t, "orders@partner.test", "3@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+1+ORDERS'"),
		signedMessage(t, "orders@partner.test", "4@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+2+ORDERS'"))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	offered := 0
	p.Deliver = func(context.Context, Received) error {
		offered++
		return retry.After(errors.New("intake answered 429"), time.Hour)
	}
	if _, err := p.PollOnce(t.Context()); retry.Wait(err, time.Minute) != time.Hour || offered != 1 {
		t.Fatalf("poll: %v, %d offered; want one, and the wait", err, offered)
	}
	// The intake's refusal of the file itself, as the service marks it (markRefusedFile, #477): a
	// permanent refusal that is the endpoint's (a token refused) leaves the mail instead.
	p.Deliver = func(context.Context, Received) error {
		return fmt.Errorf("%w: %w", ErrRefused, retry.Permanent(errors.New("intake answered 413")))
	}
	if _, err := p.PollOnce(t.Context()); err == nil || retry.IsPermanent(err) {
		t.Fatalf("poll: %v; want the refusals, which do not stop the poller", err)
	}
	st, err := user.Status("Errors", &imap.StatusOptions{NumMessages: true})
	if err != nil || *st.NumMessages != 2 {
		t.Fatalf("Errors holds %v (%v), want both messages", st, err)
	}
}

// Messages over their limit do not hold the others back: one poll delivers the message between
// them, and moves each to the error mailbox, through a new connection after each cut.
func TestIMAPMovesEveryMessageOverItsLimitInOnePoll(t *testing.T) {
	cfg, user := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("x", 4096)),
		signedMessage(t, "orders@partner.test", "2@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+1+ORDERS'"),
		signedMessage(t, "orders@partner.test", "3@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("y", 4096)))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var reported []string
	p.Archive, p.Leases, p.Owner = archive.Limit(&archive.Memory{}, 1024), &lease.Memory{}, "r1"
	p.TooLarge = func(what string, _ int64) { reported = append(reported, what) }
	p.Deliver = func(context.Context, Received) error { return nil }
	got, err := p.PollOnce(t.Context())
	if len(got) != 1 || got[0].MessageID != "2@partner.test" || !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("got %+v, %v; want the small message, and the others reported", got, err)
	}
	if len(reported) != 2 || len(p.cut) != 0 {
		t.Fatalf("reported %v, still to move %v", reported, p.cut)
	}
	st, err := user.Status("Errors", &imap.StatusOptions{NumMessages: true})
	if err != nil || *st.NumMessages != 2 || unseen(t, user, "INBOX") != 0 {
		t.Fatalf("Errors holds %v (%v), %d unseen in INBOX", st, err, unseen(t, user, "INBOX"))
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("the next poll: %v, %v; want nothing left to take", got, err)
	}
}

// A message whose reading was cut (a server that sent more than it said, which the test server
// cannot do: the cut is set by hand) is moved to the error mailbox without being read again;
// while the move fails, it stays to be moved.
func TestIMAPKeepsACutMessageUntilItIsMoved(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "1@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+1+ORDERS'"))
	cfg.ErrorMailbox = "Errors" // not created yet: the move fails
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var delivered int
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { delivered++; return errors.New("intake down") }
	if _, err := p.PollOnce(t.Context()); err == nil || delivered != 1 {
		t.Fatalf("first poll: %v, %d delivered; want the message left", err, delivered)
	}
	p.cut = []imap.UID{1} // its next reading was cut
	for poll := range 2 {
		if _, err := p.PollOnce(t.Context()); err == nil || len(p.cut) != 1 || delivered != 1 {
			t.Fatalf("poll %d: %v, %v to move, %d delivered; want the move failed, nothing read", poll, err, p.cut, delivered)
		}
	}
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := p.PollOnce(t.Context()); err != nil || len(p.cut) != 0 || delivered != 1 {
		t.Fatalf("once the mailbox exists: %v, %v to move", err, p.cut)
	}
	st, err := user.Status("Errors", &imap.StatusOptions{NumMessages: true})
	if err != nil || *st.NumMessages != 1 {
		t.Fatalf("Errors holds %v (%v)", st, err)
	}
}

// A mail the intake does not take for a reason it says is not the file's stops the poll, but not
// the mails after it for ever: the next polls try it last.
func TestIMAPTriesTheMailItStoppedAtLast(t *testing.T) {
	verdict := []string{"mx.libredi.test; dmarc=pass header.from=partner.test"}
	cfg, _ := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", verdict, "stuck"),
		signedMessage(t, "orders@partner.test", "2@partner.test", verdict, "two"),
		signedMessage(t, "orders@partner.test", "3@partner.test", verdict, "three"))
	cfg.RequireAuthentication, cfg.AuthServID = "", "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(_ context.Context, r Received) error {
		if r.MessageID == "1@partner.test" {
			return retry.Later(errors.New("intake answered 422"))
		}
		return nil
	}
	if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 0 {
		t.Fatalf("first poll: got %+v, %v; want it to stop at the first mail", got, err)
	}
	if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 2 {
		t.Fatalf("second poll: got %+v, %v; want the two others, then the first again", got, err)
	}
}

// A mail that meets a bug of the connectors stays unread where it is, and the others are taken.
func TestIMAPTakesTheOtherMailsWhenOneMeetsABug(t *testing.T) {
	cfg, user := startIMAP(t,
		signedMessage(t, "orders@partner.test", "3@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+BAD+ORDERS'"),
		signedMessage(t, "orders@partner.test", "4@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+2+ORDERS'"))
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	var taken []string
	p.Deliver = func(_ context.Context, r Received) error {
		if r.MailID == "3@partner.test" {
			panic("a bug")
		}
		taken = append(taken, r.MailID)
		return nil
	}
	for poll := 1; poll <= 2; poll++ {
		var bug *guard.Panic
		got, err := p.PollOnce(t.Context())
		if !errors.As(err, &bug) || len(got) != 2-poll {
			t.Fatalf("poll %d: %v, %v; want the bug as an error, and the other mail at once", poll, got, err)
		}
	}
	if len(taken) != 1 || taken[0] != "4@partner.test" {
		t.Errorf("took %v, want the other mail once", taken)
	}
	if n := unseen(t, user, "INBOX"); n != 1 {
		t.Errorf("%d mails unread, want the one that met the bug", n)
	}
}
