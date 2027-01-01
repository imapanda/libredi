package email

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func inUse() uint64 {
	var m runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m)
	return m.HeapAlloc
}

func allocated() uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.TotalAlloc
}

// sink is an archive that keeps nothing of a file and calls atEnd once it is read.
type sink struct {
	archive.Archive
	atEnd func()
	err   error
}

func (s sink) Put(_ context.Context, r io.Reader) (archive.Ref, int64, error) {
	n, err := io.Copy(io.Discard, r)
	if err == nil {
		err = s.err
	}
	if s.atEnd != nil {
		s.atEnd()
	}
	return archive.Ref(strings.Repeat("0", 64)), n, err
}

// repeated reads line, again and again, n times.
func repeated(line string, n int) io.Reader {
	return io.LimitReader(&loop{line: line}, int64(len(line)*n))
}

type loop struct {
	line string
	at   int
}

func (l *loop) Read(b []byte) (int, error) {
	n := 0
	for n < len(b) {
		c := copy(b[n:], l.line[l.at:])
		n, l.at = n+c, (l.at+c)%len(l.line)
	}
	return n, nil
}

const oneFile = "From: orders@partner.test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n" +
	"--b\r\nContent-Type: text/plain\r\n\r\nsee attached\r\n" +
	"--b\r\nContent-Type: application/edifact; name=large.edi\r\nContent-Transfer-Encoding: base64\r\n\r\n"

// A mail is read as it comes: at the last byte of a file of 50 MB, next to nothing of it is held.
func TestReadMailDoesNotHoldTheMail(t *testing.T) {
	line := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("UNH"), 19)) + "\r\n"
	const lines = 50_000_000 / 57
	before, most := inUse(), uint64(0)
	files, n, err := readMail(t.Context(), io.MultiReader(strings.NewReader(oneFile), repeated(line, lines), strings.NewReader("--b--\r\n")),
		sink{atEnd: func() { most = inUse() }})
	if err != nil || n != 1 || files[0].size != lines*57 || files[0].name != "large.edi" {
		t.Fatalf("%+v, %d, %v", files, n, err)
	}
	if most > before+2<<20 {
		t.Fatalf("%d bytes in use before, %d at the end of the file", before, most)
	}
}

// The headers of a mail and of its parts are held while they are read, and have a limit, all
// together: a mail over it is refused for what it costs, not for what it weighs.
func TestReadMailBoundsTheHeaders(t *testing.T) {
	top := "From: orders@partner.test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n"
	end := "\r\n\r\nUNH\r\n--b--\r\n"
	const mib = 1 << 20
	for name, mail := range map[string]io.Reader{
		"fields of the mail":         io.MultiReader(strings.NewReader(top), repeated("a:b\r\n", mib), strings.NewReader("\r\n--b\r\n"+end)),
		"one field of the mail":      io.MultiReader(strings.NewReader(top+"a: "), repeated("b", 4*mib), strings.NewReader("\r\n\r\n--b\r\n"+end)),
		"fields of a part":           io.MultiReader(strings.NewReader(top+"\r\n--b\r\n"), repeated("a:b\r\n", mib), strings.NewReader(end)),
		"one field of a part":        io.MultiReader(strings.NewReader(top+"\r\n--b\r\na: "), repeated("b", 4*mib), strings.NewReader(end)),
		"one folded field":           io.MultiReader(strings.NewReader(top+"\r\n--b\r\na: "), repeated("\r\n b", mib), strings.NewReader(end)),
		"many parts":                 io.MultiReader(strings.NewReader(top+"\r\n"), repeated("--b\r\nX-A: b\r\n\r\n\r\n", mib), strings.NewReader("--b"+end)),
		"many parts, long headers":   io.MultiReader(strings.NewReader(top+"\r\n"), repeated("--b\r\nX-A: "+strings.Repeat("b", 9000)+"\r\n\r\n\r\n", 500), strings.NewReader("--b"+end)),
		"what precedes the parts":    io.MultiReader(strings.NewReader(top+"\r\n"), repeated("text\r\n", mib), strings.NewReader("--b"+end)),
		"fields of a part, no end":   io.MultiReader(strings.NewReader(top+"\r\n--b\r\n"), repeated("a:b\r\n", mib)),
		"fields of a mail of a file": io.MultiReader(strings.NewReader("Content-Type: application/edifact\r\n"), repeated("a:b\r\n", mib)),
	} {
		t.Run(name, func(t *testing.T) {
			before := allocated()
			_, _, err := readMail(t.Context(), mail, sink{})
			if !errors.Is(err, errHeaders) {
				t.Errorf("got %v, want %v", err, errHeaders)
			}
			if took := allocated() - before; took > 64*mib {
				t.Errorf("%d bytes of memory", took)
			}
		})
	}
	// What mails are made of is far from it: a hundred files with long names, and a list of recipients.
	var b strings.Builder
	b.WriteString(top + "To: " + strings.Repeat("someone.with.a.long.name@partner.test,\r\n ", 1000) + "last@partner.test\r\n\r\n")
	for i := range maxFilesPerMail {
		fmt.Fprintf(&b, "--b\r\nContent-Type: application/edifact\r\nContent-Disposition: attachment; filename=\"%s-%d.edi\"\r\nContent-Transfer-Encoding: base64\r\n"+
			"Content-Description: %s\r\n\r\nVU5I\r\n", strings.Repeat("n", 150), i, strings.Repeat("d", 300))
	}
	b.WriteString("--b--\r\n")
	if files, n, err := readMail(t.Context(), strings.NewReader(b.String()), &archive.Memory{}); err != nil || n != maxFilesPerMail || len(files) != n {
		t.Errorf("a hundred files: %d, %v", n, err)
	}
}

func TestReadMailOfOddMails(t *testing.T) {
	part := func(headers, body string) string { return "--b\r\n" + headers + "\r\n\r\n" + body + "\r\n" }
	edi := "Content-Type: application/edifact; name=o.edi"
	for _, c := range []struct {
		name    string
		body    string
		want    []string // the content of each file
		failure string
	}{
		{"a file that is not base64", part(edi+"\r\nContent-Transfer-Encoding: base64", "VU5I*"), nil, `the file "o.edi" cannot be read`},
		{"a picture that is not base64, before a file", part("Content-Type: image/png\r\nContent-Id: <a@b>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64",
			"***"+strings.Repeat("x", 400<<10)) + part(edi, "UNH"), []string{"UNH"}, ""},
		{"base64 in lines with spaces", part(edi+"\r\nContent-Transfer-Encoding: BASE64", " VU5I\r\n\tVU5I"), []string{"UNHUNH"}, ""},
		{"quoted-printable", part(edi+"\r\nContent-Transfer-Encoding: quoted-printable", "UNH=2B1=\r\n+ORDERS=E9"), []string{"UNH+1+ORDERS\xe9"}, ""},
		{"a charset nobody knows", part("Content-Type: text/plain; charset=x-none; name=o.txt", "UNH\xff"), []string{"UNH\xff"}, ""},
		{"an encoding nobody knows", part(edi+"\r\nContent-Transfer-Encoding: x-uuencode", "begin"), nil, "unknown transfer encoding"},
		{"a multipart in a multipart", part("Content-Type: multipart/alternative; boundary=c", "--c\r\nContent-Type: text/plain\r\n\r\nhello\r\n--c\r\n"+edi+"\r\n\r\nUNH1\r\n--c--\r\nafter") +
			part(edi, "UNH2"), []string{"UNH1", "UNH2"}, ""},
		{"a mail in the mail, not opened", part("Content-Type: message/rfc822", "From: a@b.test\r\n"+edi+"\r\n\r\nUNH"), []string{"From: a@b.test\r\n" + edi + "\r\n\r\nUNH"}, ""},
		{"a signed mail", part(edi, "UNH") + part("Content-Type: application/pkcs7-signature; name=smime.p7s\r\nContent-Disposition: attachment", "MIIB"), []string{"UNH"}, ""},
		{"an empty file", part(edi, ""), []string{""}, ""},
		{"no end", "--b\r\n" + edi + "\r\n\r\nUNH", nil, "cannot be read"},
		{"no end after a part", part(edi, "UNH") + "--b\r\n" + edi, nil, "EOF"},
	} {
		t.Run(c.name, func(t *testing.T) {
			mail := "From: orders@partner.test\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n" + c.body
			if !strings.HasPrefix(c.name, "no end") {
				mail += "--b--\r\n"
			}
			a := &archive.Memory{}
			files, n, err := readMail(t.Context(), strings.NewReader(mail), a)
			if c.failure != "" {
				if err == nil || !strings.Contains(err.Error(), c.failure) {
					t.Fatalf("got %v, want %q", err, c.failure)
				}
				return
			}
			if err != nil || n != len(c.want) || len(files) != n {
				t.Fatalf("%d files, %v; want %d", n, err, len(c.want))
			}
			for i, f := range files {
				r, err := a.Get(t.Context(), f.ref)
				if err != nil {
					t.Fatal(err)
				}
				if got, _ := io.ReadAll(r); string(got) != c.want[i] {
					t.Errorf("file %d: %q, want %q", i, got, c.want[i])
				}
			}
		})
	}
}

// Whatever a mail holds, reading it ends, without a panic, with no more files than it may have, and the
// same way each time.
func FuzzReadMail(f *testing.F) {
	headers, body := multipartMixed("Content-Type: text/plain\n\nhello", "Content-Type: application/edifact; name=\"a.edi\"\nContent-Transfer-Encoding: base64\n\nVU5I")
	for _, mail := range [][]byte{mime822("a@partner.test", "1@x", headers, body), mime822("a@partner.test", "1@x", "Content-Type: application/edifact", "UNH"),
		[]byte(nestedHeader + "\r\n\r\n" + nested(3)), []byte("Content-Type: multipart/mixed; boundary=\"\"\r\n\r\n--\r\n\r\n----"),
		[]byte("Content-Type: text/plain; charset=\"x\"; name*=utf-8''%E9\r\n\r\nx"), []byte(" x\r\n"), []byte("a"), {}} {
		f.Add(mail)
	}
	f.Fuzz(func(t *testing.T, mail []byte) {
		a := &archive.Memory{}
		files, n, err := readMail(t.Context(), bytes.NewReader(mail), a)
		if len(files) > min(n, maxFilesPerMail) || err == nil && len(files) != min(n, maxFilesPerMail) {
			t.Fatalf("%d files of %d, %v", len(files), n, err)
		}
		// A byte at a time, as a slow connection gives it.
		again, m, err2 := readMail(t.Context(), iotest{bytes.NewReader(mail)}, a)
		if fmt.Sprint(files, n, err == nil) != fmt.Sprint(again, m, err2 == nil) {
			t.Fatalf("%v %d %v, then %v %d %v", files, n, err, again, m, err2)
		}
		if h, err := readHeader(mail); err == nil {
			_, _ = h.MessageID()
			_ = singleFrom(h, "a@partner.test")
			_, _ = Authenticated(fieldsOf(h), "partner.test", testMX, AuthDKIM)
		}
	})
}

type iotest struct{ r io.Reader }

func (i iotest) Read(b []byte) (int, error) { return i.r.Read(b[:min(len(b), 1)]) }

// mailServer is an IMAP server on a plain connection, which a test may watch and cut.
type mailServer struct {
	user     *imapmemserver.User
	commands atomic.Int64
	// write, when set, sees what the server sends: false closes the connection instead.
	write atomic.Pointer[func(connection int, b []byte) bool]
}

func (s *mailServer) onWrite(f func(connection int, b []byte) bool) { s.write.Store(&f) }

type serverConn struct {
	net.Conn
	s *mailServer
	n int
}

func (c serverConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	c.s.commands.Add(int64(bytes.Count(b[:n], []byte("\r\n"))))
	return n, err
}

func (c serverConn) Write(b []byte) (int, error) {
	if f := c.s.write.Load(); f != nil && !(*f)(c.n, b) {
		_ = c.Close()
		return 0, net.ErrClosed
	}
	return c.Conn.Write(b)
}

type serverListener struct {
	net.Listener
	s *mailServer
	n int
}

func (l *serverListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	l.n++
	return serverConn{c, l.s, l.n}, nil
}

func (s *mailServer) add(t *testing.T, mails ...[]byte) {
	t.Helper()
	for _, m := range mails {
		if _, err := s.user.Append("INBOX", literal{bytes.NewReader(m)}, &imap.AppendOptions{}); err != nil {
			t.Fatal(err)
		}
	}
}

// poller starts the server and returns a poller of it, which hands every file over.
func (s *mailServer) poller(t *testing.T, mails ...[]byte) *Poller {
	t.Helper()
	s.user = imapmemserver.NewUser("edi", testPassword)
	for _, mailbox := range []string{"INBOX", "Errors"} {
		if err := s.user.Create(mailbox, nil); err != nil {
			t.Fatal(err)
		}
	}
	s.add(t, mails...)
	mem := imapmemserver.New()
	mem.AddUser(s.user)
	srv := imapserver.New(&imapserver.Options{InsecureAuth: true, Caps: imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapMove: {}},
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		}})
	ln, port := listen(t, nil)
	go func() { _ = srv.Serve(&serverListener{Listener: ln, s: s}) }()
	return pollerOf(port)
}

// pollerOf is a poller of the mailbox on a port of this machine, without TLS, as the configuration
// does not allow with a password.
func pollerOf(port int) *Poller {
	return &Poller{Endpoint: "mailbox-1", password: testPassword, Owner: "r1", Archive: &archive.Memory{}, Leases: &lease.Memory{},
		Config: IMAPConfig{Server: Server{Host: "127.0.0.1", Port: port, User: "edi", TLS: TLSNone, Timeout: config.Duration(20 * time.Second)},
			AllowedSenders: []string{"@partner.test"}, AuthServID: testMX, ErrorMailbox: "Errors"},
		Deliver: func(context.Context, Received) error { return nil }}
}

// order is a mail with one file, which says which mail it is.
func order(n int) []byte {
	return mime822("orders@partner.test", fmt.Sprintf("%d@partner.test", n), fmt.Sprintf("Content-Type: application/edifact; name=%d.edi", n),
		fmt.Sprintf("UNH+%d+ORDERS'", n))
}

func sequence(n int) [][]byte {
	mails := make([][]byte, n)
	for i := range mails {
		mails[i] = order(i + 1)
	}
	return mails
}

// A mailbox of many messages costs each of them the same few commands, and a poll that runs out of
// time leaves the rest for the next one, without an error.
func TestIMAPPollOfAMailboxWithManyMessages(t *testing.T) {
	s := &mailServer{}
	const many = 1000
	p := s.poller(t, sequence(many)...)
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != many || got[0].Filename != "1.edi" || got[many-1].Filename != "1000.edi" {
		t.Fatalf("%d files, %v; want %d, in order", len(got), err, many)
	}
	// The header, the body and the flag of each; and LOGIN, SELECT, SEARCH, LOGOUT, and what the
	// client asks of its own.
	if n := s.commands.Load(); n > 3*many+20 {
		t.Fatalf("%d commands for %d messages", n, many)
	}
	s.add(t, sequence(50)...)
	p.pollFor = time.Nanosecond
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("out of time: %d files, %v; want none, and no error", len(got), err)
	}
	p.pollFor = 0
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 50 {
		t.Fatalf("%d files, %v; want the 50 left", len(got), err)
	}
}

// A mail of many megabytes goes from the mail server to the archive without being held.
func TestIMAPPollDoesNotHoldALargeMail(t *testing.T) {
	s := &mailServer{}
	line := strings.Repeat("VU5I", 19) + "\r\n"
	large := oneFile + strings.Repeat(line, 20<<20/len(line)) + "--b--\r\n"
	p := s.poller(t, []byte("Authentication-Results: "+dmarcPass("orders@partner.test")+"\r\n"+large))
	before, most := inUse(), uint64(0)
	p.Archive = sink{atEnd: func() { most = inUse() }}
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 1 || got[0].Size < 14<<20 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if most > before+4<<20 {
		t.Fatalf("%d bytes in use before, %d at the end of the file", before, most)
	}
	runtime.KeepAlive(large)
}

// A hand-over that takes longer than the two sides wait for each other does not cost the mailbox its
// connection: each mail is handed over once, and flagged (#723).
func TestIMAPPollKeepsItsConnectionDuringASlowHandOver(t *testing.T) {
	s := &mailServer{}
	p := s.poller(t, sequence(2)...)
	p.Config.Timeout = config.Duration(600 * time.Millisecond)
	offered := map[string]int{}
	p.Deliver = func(_ context.Context, r Received) error {
		offered[r.Filename]++
		time.Sleep(1500 * time.Millisecond)
		return nil
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 2 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 || offered["1.edi"] != 1 || offered["2.edi"] != 1 {
		t.Fatalf("the next poll: %+v, %v; offered %v", got, err, offered)
	}
}

// A connection that drops in the middle of a mail costs that mail the next poll, and the others
// nothing. So does a mail on which the connection drops every time.
func TestIMAPPollGoesOnWhenTheConnectionDrops(t *testing.T) {
	s := &mailServer{}
	s.onWrite(func(_ int, b []byte) bool { return !bytes.Contains(b, []byte("UNH+2+")) })
	p := s.poller(t, sequence(6)...)
	got, err := p.PollOnce(t.Context())
	if len(got) != 5 || err == nil || !strings.Contains(err.Error(), "message 2") || strings.Count(err.Error(), "message ") > 2 {
		t.Fatalf("got %d files, %v; want all but one, and its error", len(got), err)
	}
	s.add(t, order(7))
	if got, _ := p.PollOnce(t.Context()); len(got) != 1 || got[0].Filename != "7.edi" {
		t.Fatalf("the next poll: %+v; want the new mail", got)
	}
	s.write.Store(nil)
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 1 || got[0].Filename != "2.edi" {
		t.Fatalf("once it holds: %+v, %v; want the mail that was left", got, err)
	}
}

// A server that drops every connection ends the poll after a few.
func TestIMAPPollGivesUpOnAServerThatAlwaysDrops(t *testing.T) {
	var connections atomic.Int64
	s := &mailServer{}
	s.onWrite(func(n int, b []byte) bool {
		connections.Store(int64(n))
		return !bytes.Contains(b, []byte("UNH+"))
	})
	p := s.poller(t, sequence(50)...)
	if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 0 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if n := connections.Load(); n != maxReconnects+1 {
		t.Fatalf("%d connections, want %d", n, maxReconnects+1)
	}
	if n := unseen(t, s.user, "INBOX"); n != 50 {
		t.Fatalf("%d messages left, want all", n)
	}
}

// When nothing can be handed over, the fault is not the mails': a poll tries a few, not the whole
// mailbox, and takes them all once it works again.
func TestIMAPPollStopsWhenNothingCanBeHandedOver(t *testing.T) {
	s := &mailServer{}
	p := s.poller(t, sequence(50)...)
	offered := 0
	p.Deliver = func(context.Context, Received) error { offered++; return errors.New("the token is refused") }
	for poll := range 3 {
		if _, err := p.PollOnce(t.Context()); err == nil || !strings.Contains(err.Error(), "could not be handed over") {
			t.Fatalf("poll %d: %v", poll, err)
		}
	}
	if offered != 3*maxLeftInARow {
		t.Fatalf("%d offered in 3 polls, want %d", offered, 3*maxLeftInARow)
	}
	// So does a full archive, at the first.
	memory := p.Archive
	p.Archive = sink{err: errors.New("no space left on device")}
	commands := s.commands.Load()
	if _, err := p.PollOnce(t.Context()); !errors.Is(err, errStore) || s.commands.Load()-commands > 20 {
		t.Fatalf("%v, %d commands; want one try", err, s.commands.Load()-commands)
	}
	p.Archive = memory
	p.Deliver = func(context.Context, Received) error { return nil }
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 50 {
		t.Fatalf("once it works: %d files, %v; want 50", len(got), err)
	}
}

// A mail that fails every time does not hold the others back, whatever it makes its hand-over say.
func TestIMAPPollPutsAMailThatFailsAfterTheOthers(t *testing.T) {
	for name, failure := range map[string]error{"an error": errors.New("intake answered 500"),
		"an error that stops the poll": retry.Later(errors.New("intake answered 503"))} {
		t.Run(name, func(t *testing.T) {
			s := &mailServer{}
			p := s.poller(t, sequence(4)...)
			p.Deliver = func(_ context.Context, r Received) error {
				if r.Filename == "1.edi" {
					return failure
				}
				return nil
			}
			taken := 0
			for range 2 {
				got, err := p.PollOnce(t.Context())
				if err == nil {
					t.Fatal("no error")
				}
				taken += len(got)
			}
			if taken != 3 || len(p.failures) != 1 {
				t.Fatalf("%d files in two polls, want the 3 others; remembered %v", taken, p.failures)
			}
			s.add(t, order(5))
			if got, _ := p.PollOnce(t.Context()); len(got) != 1 || got[0].Filename != "5.edi" {
				t.Fatalf("a new mail: %+v", got)
			}
		})
	}
}

// Mails that cannot be taken go to the error mailbox one by one, and the poll says so without an
// error per mail when there are many.
func TestIMAPPollReportsManyErrorsInShort(t *testing.T) {
	s := &mailServer{}
	mails := [][]byte{}
	for i := range 60 {
		mails = append(mails, mime822("orders@partner.test", fmt.Sprintf("%d@partner.test", i), "Content-Type: application/edifact\nContent-Transfer-Encoding: base64", "*"))
	}
	p := s.poller(t, append(mails, order(61))...)
	got, err := p.PollOnce(t.Context())
	if len(got) != 1 || err == nil || !strings.Contains(err.Error(), "and 40 more messages with an error") || strings.Count(err.Error(), "message ") != maxErrors {
		t.Fatalf("%d files, %v", len(got), err)
	}
	if n := mailboxCount(t, s.user, "Errors"); n != 60 {
		t.Fatalf("%d messages in Errors, want 60", n)
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("the next poll: %+v, %v", got, err)
	}
}

// Two replicas of one mailbox: the lease lets one at a time in, and each mail is handed over once.
func TestIMAPPollOfTwoReplicas(t *testing.T) {
	s := &mailServer{}
	first := s.poller(t, sequence(40)...)
	second := *first
	second.Owner = "r2"
	var mu sync.Mutex
	offered := map[string]int{}
	deliver := func(_ context.Context, r Received) error {
		mu.Lock()
		defer mu.Unlock()
		offered[r.Filename]++
		return nil
	}
	first.Deliver, second.Deliver = deliver, deliver
	var wg sync.WaitGroup
	for _, p := range []*Poller{first, &second} {
		wg.Go(func() {
			for range 20 {
				if _, err := p.PollOnce(t.Context()); err != nil && !errors.Is(err, lease.ErrHeld) {
					t.Errorf("%s: %v", p.Owner, err)
				}
			}
		})
	}
	wg.Wait()
	if len(offered) != 40 {
		t.Fatalf("%d mails handed over, want 40", len(offered))
	}
	for name, n := range offered {
		if n != 1 {
			t.Errorf("%s handed over %d times", name, n)
		}
	}
}

// A mailbox made anew gives the same UIDs to other mails: what was remembered of them is forgotten.
func TestIMAPPollOfAMailboxMadeAnew(t *testing.T) {
	s := &mailServer{}
	p := s.poller(t)
	p.Config.Mailbox = "Orders"
	remake := func(mails ...[]byte) {
		t.Helper()
		_ = s.user.Delete("Orders")
		if err := s.user.Create("Orders", nil); err != nil {
			t.Fatal(err)
		}
		for _, m := range mails {
			if _, err := s.user.Append("Orders", literal{bytes.NewReader(m)}, &imap.AppendOptions{}); err != nil {
				t.Fatal(err)
			}
		}
	}
	remake(order(1))
	p.Deliver = func(context.Context, Received) error { return errors.New("not now") }
	if _, err := p.PollOnce(t.Context()); err == nil || len(p.failures) != 1 {
		t.Fatalf("%v, remembered %v", err, p.failures)
	}
	p.cut = []imap.UID{1} // and its reading was cut
	remake(order(2))
	p.Deliver = func(context.Context, Received) error { return nil }
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 1 || got[0].Filename != "2.edi" {
		t.Fatalf("got %+v, %v; want the mail that has the UID now", got, err)
	}
}

// A server that answers without end is cut, having made the client hold a little: on a mail, which
// then goes to the error mailbox without being asked for again, and on a search.
func TestIMAPPollBoundsTheAnswersOfTheServer(t *testing.T) {
	for _, endless := range []string{"SEARCH", "ENVELOPE", "HEADER", "BODY"} {
		t.Run(endless, func(t *testing.T) {
			ln, port := listen(t, nil)
			var moved atomic.Int64
			go func() {
				for {
					conn, err := ln.Accept()
					if err != nil {
						return
					}
					go func() {
						defer func() { _ = conn.Close() }()
						flood := func(start string) { _, _ = io.Copy(conn, io.MultiReader(strings.NewReader(start), &loop{line: "1 "})) }
						_, _ = io.WriteString(conn, "* OK [CAPABILITY IMAP4rev1 MOVE] ready\r\n")
						for lines := bufio.NewScanner(conn); lines.Scan(); {
							tag, command, _ := strings.Cut(lines.Text(), " ")
							switch {
							case strings.HasPrefix(command, "CAPABILITY"):
								_, _ = io.WriteString(conn, "* CAPABILITY IMAP4rev1 MOVE\r\n")
							case strings.HasPrefix(command, "SELECT"):
								_, _ = io.WriteString(conn, "* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n")
							case strings.HasPrefix(command, "UID SEARCH") && endless == "SEARCH":
								flood("* SEARCH 1 ")
							case strings.HasPrefix(command, "UID SEARCH"):
								if moved.Load() == 0 {
									_, _ = io.WriteString(conn, "* SEARCH 1\r\n")
								} else {
									_, _ = io.WriteString(conn, "* SEARCH\r\n")
								}
							case strings.HasPrefix(command, "UID MOVE"):
								moved.Add(1)
							case strings.HasPrefix(command, "UID FETCH") && strings.Contains(command, "ENVELOPE"):
								const size, envelope = "* 1 FETCH (UID 1 RFC822.SIZE 100 ", `ENVELOPE (NIL "s" (("" NIL "orders" "partner.test")) NIL NIL NIL NIL NIL NIL "<1@partner.test>") `
								header := "Authentication-Results: " + dmarcPass("orders@partner.test") + "\r\nFrom: orders@partner.test\r\nContent-Type: application/edifact\r\n\r\n"
								switch endless {
								case "ENVELOPE":
									flood(size + "ENVELOPE (NIL {2000000000}\r\n")
								case "HEADER":
									flood(size + envelope + "BODY[HEADER] {2000000000}\r\n")
								default:
									_, _ = fmt.Fprintf(conn, "%s%sBODY[HEADER] {%d}\r\n%s)\r\n", size, envelope, len(header), header)
								}
							case strings.HasPrefix(command, "UID FETCH"):
								flood("* 1 FETCH (UID 1 BODY[] {2000000000}\r\n")
							}
							_, _ = io.WriteString(conn, tag+" OK done\r\n")
						}
					}()
				}
			}()
			p := pollerOf(port)
			before := allocated()
			if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 0 {
				t.Fatalf("got %+v, %v", got, err)
			}
			if took := allocated() - before; took > 100<<20 {
				t.Fatalf("%d bytes of memory", took)
			}
			if want := int64(1); endless != "SEARCH" && moved.Load() != want {
				t.Fatalf("moved %d times, want once", moved.Load())
			}
		})
	}
}
