package email

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	gomail "github.com/emersion/go-message/mail"
	"github.com/emersion/go-smtp"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// hangUp, as an answer of a relay, closes the connection instead.
const hangUp = "hang up"

// relay is an SMTP server that answers each command as a test says.
type relay struct {
	// answers are the replies to the commands by their first word, instead of the usual ones;
	// "GREETING" is the first line, and "MAIL 2" the second MAIL of all the connections.
	answers map[string]string
	// end answers the end of the n-th mail, from 1; nil takes it. An empty answer is none.
	end func(n int) string
	// extensions, after EHLO, besides the name.
	extensions []string
	// cut closes the connection after so many bytes of a mail.
	cut int

	mu       sync.Mutex
	commands []string
	seen     map[string]int
	mails    [][]byte // each mail received to its end, as sent
	accepted int
}

func (r *relay) start(t *testing.T) SMTPConfig {
	t.Helper()
	r.seen = map[string]int{}
	ln, port := listen(t, nil)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go r.serve(conn)
		}
	}()
	return SMTPConfig{Server: Server{Host: "127.0.0.1", Port: port, TLS: TLSNone, Timeout: config.Duration(10 * time.Second)},
		From: "Libredi <edi@libredi.test>"}
}

func (r *relay) answer(command, usual string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	word, _, _ := strings.Cut(strings.ToUpper(command), " ")
	r.seen[word]++
	if word != "GREETING" {
		r.commands = append(r.commands, command)
	}
	if a, ok := r.answers[fmt.Sprintf("%s %d", word, r.seen[word])]; ok {
		return a
	}
	if a, ok := r.answers[word]; ok {
		return a
	}
	return usual
}

func (r *relay) serve(conn net.Conn) {
	defer func() { _ = conn.Close() }()
	in := bufio.NewReader(conn)
	say := func(line string) bool {
		if line == hangUp {
			return false
		}
		_, err := io.WriteString(conn, line+"\r\n")
		return err == nil
	}
	if !say(r.answer("GREETING", "220 relay.test")) {
		return
	}
	for {
		line, err := in.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		usual := "250 ok"
		switch strings.ToUpper(strings.Fields(line + " x")[0]) {
		case "EHLO":
			usual = strings.Join(append([]string{"250-relay.test"}, r.extensions...), "\r\n250-") + "\r\n250 HELP"
		case "AUTH":
			usual = "235 welcome"
		case "DATA":
			usual = "354 go on"
		case "QUIT":
			usual = "221 bye"
		}
		reply := r.answer(line, usual)
		if !say(reply) {
			return
		}
		if !strings.HasPrefix(reply, "354") {
			continue
		}
		var mail bytes.Buffer
		for {
			line, err := in.ReadString('\n')
			if err != nil {
				return // not to its end: no mail
			}
			if line == ".\r\n" {
				break
			}
			mail.WriteString(strings.TrimPrefix(line, "."))
			if r.cut > 0 && mail.Len() > r.cut {
				return
			}
		}
		r.mu.Lock()
		r.mails = append(r.mails, mail.Bytes())
		n := len(r.mails)
		r.mu.Unlock()
		reply = "250 taken"
		if r.end != nil {
			reply = r.end(n)
		}
		if strings.HasPrefix(reply, "250") {
			r.mu.Lock()
			r.accepted++
			r.mu.Unlock()
		}
		if reply == "" {
			_, _ = io.Copy(io.Discard, in) // says nothing until the client gives up
			return
		}
		if !say(reply) {
			return
		}
	}
}

func (r *relay) counts() (connections, mails, accepted int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.seen["GREETING"], len(r.mails), r.accepted
}

var threeTries = retry.Policy{MaxAttempts: 3, Initial: time.Millisecond, Max: time.Millisecond}

func sender(t *testing.T, cfg SMTPConfig, a archive.Archive) *Sender {
	t.Helper()
	s, err := NewSender(cfg, env, a)
	if err != nil {
		t.Fatal(err)
	}
	s.Retry = threeTries
	return s
}

// orders is a mail with one archived file.
func orders(t *testing.T, a archive.Archive, content string) Mail {
	t.Helper()
	ref, _, err := a.Put(t.Context(), strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	return Mail{To: []string{"orders@partner.test", "Second <second@partner.test>"}, Subject: "orders", Text: "File attached",
		Attachments: []Attachment{{Filename: "orders.edi", ContentType: "application/edifact", Ref: ref}}, MessageID: "1@libredi.test"}
}

// What fails before the end of the mail is sent: a reason that may pass is tried again, another is
// not, and the relay never has a whole mail.
func TestSMTPFailuresBeforeTheEndOfTheMail(t *testing.T) {
	large := strings.Repeat("UNH+1+ORDERS'", 20_000)
	for _, c := range []struct {
		name      string
		relay     *relay
		user      bool
		content   string
		to        string
		permanent bool
		is        error
	}{
		{name: "busy at the greeting", relay: &relay{answers: map[string]string{"GREETING": "421 too many connections"}}},
		{name: "refused at the greeting", relay: &relay{answers: map[string]string{"GREETING": "554 not you"}}, permanent: true},
		{name: "hangs up at the greeting", relay: &relay{answers: map[string]string{"GREETING": hangUp}}},
		{name: "an answer that is none", relay: &relay{answers: map[string]string{"GREETING": "HTTP/1.1 400 Bad Request"}}},
		{name: "hangs up at EHLO", relay: &relay{answers: map[string]string{"EHLO": hangUp}}, user: true},
		{name: "the sender, later", relay: &relay{answers: map[string]string{"MAIL": "451 greylisted"}}},
		{name: "the sender, never", relay: &relay{answers: map[string]string{"MAIL": "550 unknown sender"}}, permanent: true},
		{name: "a recipient, later", relay: &relay{answers: map[string]string{"RCPT": "450 mailbox busy"}}},
		{name: "the second recipient, never", relay: &relay{answers: map[string]string{"RCPT 2": "550 no such user"}}, permanent: true},
		{name: "the mail, later", relay: &relay{answers: map[string]string{"DATA": "452 no space"}}},
		{name: "the mail, never", relay: &relay{answers: map[string]string{"DATA": "554 no valid recipients"}}, permanent: true},
		{name: "an address that needs SMTPUTF8", relay: &relay{}, permanent: true, to: "orders@b\u00fccher.test"},
		{name: "a login refused for another reason", user: true, permanent: true,
			relay: &relay{extensions: []string{"AUTH PLAIN"}, answers: map[string]string{"AUTH": "530 start TLS first"}}},
		{name: "a refused password", user: true, permanent: true, is: ErrLogin,
			relay: &relay{extensions: []string{"AUTH PLAIN"}, answers: map[string]string{"AUTH": "535 wrong password"}}},
		{name: "a login, later", user: true,
			relay: &relay{extensions: []string{"AUTH PLAIN"}, answers: map[string]string{"AUTH": "454 directory down"}}},
		{name: "no login at all", user: true, permanent: true, is: ErrLogin},
		{name: "no login we know", user: true, permanent: true, is: ErrLogin, relay: &relay{extensions: []string{"AUTH CRAM-MD5"}}},
		{name: "a mail over the relay's size", permanent: true, is: ErrMailTooLarge, content: large,
			relay: &relay{extensions: []string{"SIZE 20000"}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := c.relay
			if r == nil {
				r = &relay{}
			}
			cfg := r.start(t)
			a := &archive.Memory{}
			s := sender(t, cfg, a)
			if c.user {
				s.Config.User, s.password = "edi", testPassword
			}
			if c.content == "" {
				c.content = "UNH+1+ORDERS'"
			}
			m := orders(t, a, c.content)
			if c.to != "" {
				m.To = []string{c.to}
			}
			_, err := s.Send(t.Context(), m)
			if errors.Is(err, ErrLogin) != errors.Is(c.is, ErrLogin) {
				t.Fatalf("got %v: a refused login or not?", err)
			}
			if err == nil || retry.IsPermanent(err) != c.permanent || c.is != nil && !errors.Is(err, c.is) || errors.Is(err, ErrUnconfirmed) {
				t.Fatalf("got %v (permanent: %v)", err, retry.IsPermanent(err))
			}
			want := 3
			if c.permanent {
				want = 1
			}
			if connections, mails, _ := r.counts(); connections != want || mails != 0 {
				t.Fatalf("%d connections and %d whole mails, want %d and none", connections, mails, want)
			}
		})
	}
}

// A relay that hangs up in the middle of a mail does not have it: it is sent again. The file is larger
// than what the system holds for a connection, or the end could have left before the hanging up was
// known, and nobody could tell.
func TestSMTPHangingUpInTheMiddleOfAMail(t *testing.T) {
	r := &relay{cut: 1000}
	s := sender(t, r.start(t), endless{size: 48 << 20})
	_, err := s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Attachments: []Attachment{{Filename: "large.edi"}}})
	if err == nil || retry.IsPermanent(err) {
		t.Fatalf("got %v, want an error to try again", err)
	}
	if connections, mails, _ := r.counts(); connections != 3 || mails != 0 {
		t.Fatalf("%d connections, %d whole mails; want 3 and none", connections, mails)
	}
}

// What happens at the end of the mail, when the relay may take it: it is sent again only when the
// relay said it did not take it. Without its word, a person decides.
func TestSMTPEndOfTheMail(t *testing.T) {
	always := func(reply string) func(int) string { return func(int) string { return reply } }
	for _, c := range []struct {
		name  string
		end   func(n int) string
		mails int
		is    error
		code  int
	}{
		{name: "taken", end: always("250 taken"), mails: 1},
		{name: "taken, with another code", end: always("251 queued elsewhere"), mails: 1},
		{name: "a code that says neither", end: always("354 go on"), mails: 1, is: ErrUnconfirmed},
		{name: "refused for now, then taken", mails: 2, end: func(n int) string {
			if n == 1 {
				return "451 try again"
			}
			return "250 taken"
		}},
		{name: "refused for now, always", end: always("452 no space"), mails: 3, code: 452},
		{name: "refused for good", end: always("552 too large"), mails: 1, code: 552},
		{name: "hangs up without a word", end: always(hangUp), mails: 1, is: ErrUnconfirmed},
		{name: "says nothing", end: always(""), mails: 1, is: ErrUnconfirmed},
		{name: "an answer that is none", end: always("what?"), mails: 1, is: ErrUnconfirmed},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := &relay{end: c.end}
			a := &archive.Memory{}
			s := sender(t, r.start(t), a)
			if c.name == "says nothing" {
				s.answer = 200 * time.Millisecond
			}
			_, err := s.Send(t.Context(), orders(t, a, "UNH+1+ORDERS'"))
			if (err == nil) != (c.is == nil && c.code == 0) || !errors.Is(err, c.is) && c.is != nil {
				t.Fatalf("got %v, want %v", err, c.is)
			}
			if c.is != nil && !retry.IsPermanent(err) {
				t.Fatalf("%v would be tried again", err)
			}
			if refused := (*smtp.SMTPError)(nil); c.code != 0 && (!errors.As(err, &refused) || refused.Code != c.code || retry.IsPermanent(err) != (c.code >= 500)) {
				t.Fatalf("got %v, want the answer %d", err, c.code)
			}
			if _, mails, _ := r.counts(); mails != c.mails {
				t.Fatalf("the relay got %d mails, want %d", mails, c.mails)
			}
		})
	}
}

// A relay that takes longer to answer the end of a mail than any other step may take (#723) gets
// the mail once.
func TestSMTPWaitsForASlowAnswerToTheEnd(t *testing.T) {
	r := &relay{end: func(int) string {
		time.Sleep(1500 * time.Millisecond)
		return "250 taken, at last"
	}}
	cfg := r.start(t)
	cfg.Timeout = config.Duration(500 * time.Millisecond)
	a := &archive.Memory{}
	s := sender(t, cfg, a)
	if _, err := s.Send(t.Context(), orders(t, a, "UNH+1+ORDERS'")); err != nil {
		t.Fatal(err)
	}
	if _, mails, accepted := r.counts(); mails != 1 || accepted != 1 {
		t.Fatalf("the relay got %d mails and took %d, want one", mails, accepted)
	}
}

// A relay that sends its answer a byte at a time holds the sender no longer than the wait for it.
func TestSMTPTheWaitForTheAnswerIsATotal(t *testing.T) {
	ln, port := listen(t, nil)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		in := bufio.NewReader(conn)
		_, _ = io.WriteString(conn, "220 slow.test\r\n")
		for {
			line, err := in.ReadString('\n')
			switch {
			case err != nil:
				return
			case line == ".\r\n":
				for {
					if _, err := io.WriteString(conn, "2"); err != nil {
						return
					}
					time.Sleep(20 * time.Millisecond)
				}
			case strings.HasPrefix(line, "DATA"):
				_, _ = io.WriteString(conn, "354 go on\r\n")
			case strings.HasPrefix(line, "EHLO"), strings.HasPrefix(line, "MAIL"), strings.HasPrefix(line, "RCPT"):
				_, _ = io.WriteString(conn, "250 ok\r\n")
			}
		}
	}()
	a := &archive.Memory{}
	s := sender(t, SMTPConfig{Server: Server{Host: "127.0.0.1", Port: port, TLS: TLSNone}, From: "edi@libredi.test"}, a)
	s.answer = 300 * time.Millisecond
	done := make(chan error, 1)
	go func() {
		_, err := s.Send(t.Context(), orders(t, a, "UNH+1+ORDERS'"))
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, ErrUnconfirmed) {
			t.Fatalf("got %v, want %v", err, ErrUnconfirmed)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the sender still waits")
	}
}

// The job is checked before the end of the mail: when it is no longer ours, the mail is not ended,
// so the relay drops it. Once the end is sent, a job that is stopped leaves the mail unconfirmed.
func TestSMTPAsksBeforeTheEndOfTheMail(t *testing.T) {
	r := &relay{}
	a := &archive.Memory{}
	s := sender(t, r.start(t), a)
	m := orders(t, a, "UNH+1+ORDERS'")
	lost := errors.New("the job is another's")
	m.Ending = func(context.Context) error { return lost }
	// Not for good: the job is tried again, or not, by whoever has it. But not here and now.
	if _, err := s.Send(t.Context(), m); !errors.Is(err, lost) || retry.IsPermanent(err) {
		t.Fatalf("got %v, want %v", err, lost)
	}
	if connections, mails, _ := r.counts(); connections != 1 || mails != 0 {
		t.Fatalf("%d connections, %d whole mails; want one and none", connections, mails)
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	silent := &relay{end: func(int) string {
		cancel() // the relay has the end, and the job is stopped
		return ""
	}}
	s = sender(t, silent.start(t), a)
	m.Ending = func(context.Context) error { return nil }
	if _, err := s.Send(ctx, m); !errors.Is(err, ErrUnconfirmed) || !retry.IsPermanent(err) {
		t.Fatalf("got %v, want %v", err, ErrUnconfirmed)
	}
	if connections, mails, _ := silent.counts(); connections != 1 || mails != 1 {
		t.Fatalf("%d connections, %d mails; want one of each", connections, mails)
	}
}

// The size given to the relay is the size of the mail, and the mail goes through any relay: seven
// bits, and no line over the limit of RFC 5322.
func TestSMTPAnnouncesTheSizeOfTheMail(t *testing.T) {
	password := base64.StdEncoding.EncodeToString([]byte(testPassword))
	r := &relay{extensions: []string{"SIZE 30000000", "AUTH LOGIN XOAUTH2"}, // a server without PLAIN
		answers: map[string]string{"AUTH": "334 UGFzc3dvcmQ6", strings.ToUpper(password): "235 welcome"}}
	a := &archive.Memory{}
	s := sender(t, r.start(t), a)
	s.Config.User, s.password = "edi", testPassword
	m := orders(t, a, strings.Repeat("UNB+UNOC:3+\xe9\xe8\x00.\n..\r'", 5000))
	m.Text, m.Subject = "Ci-joint : the file, with an accent: \u00e9", "Commande \u00e9t\u00e9"
	if _, err := s.Send(t.Context(), m); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if want := fmt.Sprintf("MAIL FROM:<edi@libredi.test> SIZE=%d", len(r.mails[0])); !slices.Contains(r.commands, want) {
		t.Errorf("no %q in %q", want, r.commands)
	}
	for line := range bytes.SplitSeq(r.mails[0], []byte("\r\n")) {
		if len(line) > 998 || bytes.ContainsFunc(line, func(c rune) bool { return c > 126 || c == '\n' || c == '\r' || c == 0 }) {
			t.Fatalf("a line of %d bytes: %.80q", len(line), line)
		}
	}
	parsed, err := gomail.CreateReader(bytes.NewReader(r.mails[0]))
	if err != nil {
		t.Fatal(err)
	}
	if subject, err := parsed.Header.Subject(); err != nil || subject != m.Subject {
		t.Errorf("subject %q, %v", subject, err)
	}
	if v := parsed.Header.Get("Auto-Submitted"); v != "auto-generated" {
		t.Errorf("Auto-Submitted: %q", v)
	}
	if _, err := parsed.NextPart(); err != nil {
		t.Fatal(err)
	}
	part, err := parsed.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	if ref, _, err := a.Put(t.Context(), part.Body); err != nil || ref != m.Attachments[0].Ref {
		t.Errorf("the attachment is another file: %v", err)
	}
}

// What a mail is made of stays in its place: a line break in a subject or a file name makes no
// header, and a name keeps its characters.
func TestSMTPNothingMakesAHeaderOfItsOwn(t *testing.T) {
	const more = "x\r\nBcc: someone@else.test\r\n\r\nbody"
	for _, name := range []string{more, "commande \u00e9t\u00e9 \u65e5\u672c.edi", `a"b\c.edi`, "a; filename=b.edi", strings.Repeat("long ", 40) + ".edi"} {
		r := &relay{}
		a := &archive.Memory{}
		s := sender(t, r.start(t), a)
		m := orders(t, a, "UNH+1+ORDERS'")
		m.Subject, m.Attachments[0].Filename = name, name
		_, err := s.Send(t.Context(), m)
		if err != nil {
			if name != more || !retry.IsPermanent(err) {
				t.Errorf("%q: %v", name, err)
			}
			if _, mails, _ := r.counts(); mails != 0 {
				t.Errorf("%q: refused, and sent", name)
			}
			continue
		}
		parsed, err := gomail.CreateReader(bytes.NewReader(r.mails[0]))
		if err != nil {
			t.Fatal(err)
		}
		if parsed.Header.Has("Bcc") {
			t.Errorf("%q makes a Bcc", name)
		}
		if subject, err := parsed.Header.Subject(); err != nil || subject != name {
			t.Errorf("subject %q (%v), want %q", subject, err, name)
		}
		_, _ = parsed.NextPart()
		part, err := parsed.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		if got, err := part.Header.(*gomail.AttachmentHeader).Filename(); err != nil || got != name {
			t.Errorf("file name %q (%v), want %q", got, err, name)
		}
	}
}

func TestCheckAddress(t *testing.T) {
	for _, good := range []string{"orders@partner.test", "Orders <orders@partner.test>", "o.r+d-e_r/s@sub.partner.test",
		`"Orders, North" <orders@partner.test>`, "orders@b\u00fccher.test", "orders@[192.0.2.1]"} {
		if err := CheckAddress(good); err != nil {
			t.Errorf("%q: %v", good, err)
		}
	}
	for _, bad := range []string{"", "orders", "@partner.test", "orders@", "a@b.test, c@d.test", `"a b"@partner.test`,
		`"a> SIZE=1"@partner.test`, `"a@evil.test"@partner.test`, "a@b.test\r\nRCPT TO:<c@d.test>", "a@b.test\u0000",
		strings.Repeat("a", 250) + "@partner.test"} {
		if CheckAddress(bad) == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// endless is an archive whose one file is size bytes, never held. atEnd is called once they are
// read, and then reading it fails with err.
type endless struct {
	archive.Archive
	size  int64
	atEnd func()
	err   error
}

func (e endless) Get(context.Context, archive.Ref) (io.ReadCloser, error) {
	if e.err != nil && e.size == 0 {
		return nil, e.err
	}
	return io.NopCloser(io.MultiReader(io.LimitReader(zeros{}, e.size), ending{e})), nil
}

type zeros struct{}

func (zeros) Read(b []byte) (int, error) { clear(b); return len(b), nil }

type ending struct{ endless }

func (e ending) Read([]byte) (int, error) {
	if e.atEnd != nil {
		e.atEnd()
	}
	return 0, cmp.Or(e.err, io.EOF)
}

// A file goes to the relay as it is read: when the last byte of one of 50 MiB is, next to nothing of
// it is in memory.
func TestSMTPDoesNotHoldTheFile(t *testing.T) {
	const size = 50 << 20
	ln, port := listen(t, nil)
	received := make(chan int64, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		in := bufio.NewReader(conn)
		_, _ = io.WriteString(conn, "220 large.test\r\n")
		total, inMail := int64(0), false
		for {
			line, err := in.ReadSlice('\n')
			switch {
			case err != nil:
				return
			case inMail && len(line) == 3 && line[0] == '.':
				inMail = false
				received <- total
				_, _ = io.WriteString(conn, "250 taken\r\n")
			case inMail:
				total += int64(len(line))
			case bytes.HasPrefix(line, []byte("DATA")):
				inMail = true
				_, _ = io.WriteString(conn, "354 go on\r\n")
			default:
				_, _ = io.WriteString(conn, "250 ok\r\n")
			}
		}
	}()
	inUse := func() uint64 {
		var m runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	before, most := inUse(), uint64(0)
	s := sender(t, SMTPConfig{Server: Server{Host: "127.0.0.1", Port: port, TLS: TLSNone}, From: "edi@libredi.test"},
		endless{size: size, atEnd: func() { most = max(most, inUse()) }})
	if _, err := s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Attachments: []Attachment{{Filename: "large.edi"}}}); err != nil {
		t.Fatal(err)
	}
	if got := <-received; got < size*4/3 {
		t.Fatalf("the relay got %d bytes of a mail of %d", got, size)
	}
	if most == 0 || most > before+4<<20 {
		t.Fatalf("%d bytes in use before, %d at the end of a file of %d", before, most, size)
	}
}

// A file the archive does not have, or has damaged, is known before the relay is called.
func TestSMTPChecksTheFileFirst(t *testing.T) {
	for _, a := range []endless{{err: archive.ErrNotFound}, {err: archive.ErrCorrupted, size: 100_000}} {
		r := &relay{}
		s := sender(t, r.start(t), a)
		_, err := s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Attachments: []Attachment{{Filename: "o.edi"}}})
		if !errors.Is(err, a.err) || !retry.IsPermanent(err) {
			t.Errorf("got %v, want %v for good", err, a.err)
		}
		if connections, _, _ := r.counts(); connections != 0 {
			t.Errorf("%v: %d connections, want none", a.err, connections)
		}
	}
}
