package email

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Mail servers that go silent, cut a message or lie about its size (#610), written line by line:
// the servers of the other tests cannot misbehave so.

const faultTimeout = 300 * time.Millisecond

// script serves each connection of a listener with handle, which gets its lines one by one.
func script(t *testing.T, ln net.Listener, handle func(conn net.Conn, lines *bufio.Scanner)) {
	t.Helper()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				lines := bufio.NewScanner(conn)
				lines.Buffer(nil, 1<<20)
				handle(conn, lines)
			}()
		}
	}()
}

// wait holds the connection open and silent until the client closes it.
func wait(conn net.Conn) { _, _ = io.Copy(io.Discard, conn) }

// A relay that fails before the end of a mail gets it again, under the same Message-ID, and never
// for longer than the timeout of the endpoint lets it. One that does not confirm that end may have
// the mail or not: it is not sent a second time.
func TestSMTPSendsOnceAMailTheRelayDidNotConfirm(t *testing.T) {
	const ok, silence, cut = "ok", "silence", "cut"
	for name, tc := range map[string]struct {
		at, fault string
		tries     int // connections
		received  int // mails the relay read whole
		err       bool
	}{
		"silent from the start":         {"greeting", silence, 2, 0, true},
		"silent before the mail":        {"DATA", silence, 2, 0, true},
		"closes before the mail":        {"DATA", cut, 2, 0, true},
		"silent after the mail":         {"end", silence, 1, 1, true},
		"closes after the mail":         {"end", cut, 1, 1, true},
		"confirms, then silent at QUIT": {"QUIT", silence, 1, 1, false},
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			var ids []string
			tries := 0
			ln, port := listen(t, nil)
			script(t, ln, func(conn net.Conn, lines *bufio.Scanner) {
				mu.Lock()
				tries++
				mu.Unlock()
				// answer misbehaves at the step of the case, and says whether to go on.
				answer := func(step, line string) bool {
					if step == tc.at && tc.fault == silence {
						wait(conn)
						return false
					}
					if step == tc.at && tc.fault == cut {
						return false
					}
					_, _ = io.WriteString(conn, line+"\r\n")
					return true
				}
				if !answer("greeting", "220 relay ready") {
					return
				}
				for lines.Scan() {
					switch verb, _, _ := strings.Cut(lines.Text(), " "); verb {
					case "DATA":
						if !answer("DATA", "354 go on") {
							return
						}
						for lines.Scan() && lines.Text() != "." {
							if id, found := strings.CutPrefix(lines.Text(), "Message-Id: "); found {
								mu.Lock()
								ids = append(ids, id)
								mu.Unlock()
							}
						}
						if !answer("end", "250 queued") {
							return
						}
					case "QUIT":
						answer("QUIT", "221 bye")
						return
					default:
						if !answer(verb, "250 "+ok) {
							return
						}
					}
				}
			})
			s, err := NewSender(SMTPConfig{Server: Server{Host: "127.0.0.1", Port: port, TLS: TLSNone,
				Timeout: config.Duration(faultTimeout)}, From: "edi@libredi.test"}, env, &archive.Memory{})
			if err != nil {
				t.Fatal(err)
			}
			s.Retry = retry.Policy{MaxAttempts: 2, Initial: time.Millisecond, Max: time.Millisecond}
			s.answer = faultTimeout // instead of ten minutes
			started := time.Now()
			_, err = s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Subject: "s", Text: "t", MessageID: "d-1@libredi.test"})
			if took := time.Since(started); took > 30*time.Second {
				t.Errorf("took %v, its timeout is %v", took, faultTimeout)
			}
			unconfirmed := tc.at == "end"
			if (err != nil) != tc.err || retry.IsPermanent(err) != unconfirmed || errors.Is(err, ErrUnconfirmed) != unconfirmed {
				t.Errorf("%v (permanent: %v); want an error: %v, unconfirmed: %v", err, retry.IsPermanent(err), tc.err, unconfirmed)
			}
			mu.Lock()
			defer mu.Unlock()
			if tries != tc.tries {
				t.Errorf("%d connections, want %d", tries, tc.tries)
			}
			if want := slices.Repeat([]string{"<d-1@libredi.test>"}, tc.received); !slices.Equal(ids, want) {
				t.Errorf("the relay read the mails %q, want %q", ids, want)
			}
		})
	}
}

// badIMAP is a mailbox whose messages, by UID, go wrong as their body is sent: bodies writes what
// follows "BODY[] ", and says whether the connection goes on.
type badIMAP struct {
	size   int // what the server says of every message: its RFC822.SIZE
	bodies []func(conn net.Conn) bool

	mu       sync.Mutex
	commands []string
}

func (b *badIMAP) received(part string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.ContainsFunc(b.commands, func(c string) bool { return strings.Contains(c, part) })
}

func (b *badIMAP) serve(conn net.Conn, lines *bufio.Scanner) {
	reply := func(format string, a ...any) { _, _ = fmt.Fprintf(conn, format+"\r\n", a...) }
	reply("* OK ready")
	for lines.Scan() {
		tag, command, _ := strings.Cut(lines.Text(), " ")
		b.mu.Lock()
		b.commands = append(b.commands, command)
		b.mu.Unlock()
		var uid int
		_, _ = fmt.Sscanf(command, "UID FETCH %d", &uid)
		switch {
		case strings.HasPrefix(command, "CAPABILITY"):
			reply("* CAPABILITY IMAP4rev1 MOVE")
		case strings.HasPrefix(command, "SELECT"):
			reply("* %d EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n* OK [UIDNEXT 9] next", len(b.bodies))
		case strings.HasPrefix(command, "UID SEARCH"):
			uids := ""
			for i := range b.bodies {
				uids += fmt.Sprintf(" %d", i+1)
			}
			reply("* SEARCH%s", uids)
		case strings.Contains(command, "ENVELOPE"):
			reply(`* %d FETCH (UID %d RFC822.SIZE %d ENVELOPE (NIL "orders" ((NIL NIL "orders" "partner.test")) NIL NIL NIL NIL NIL NIL "<%d@partner.test>"))`,
				uid, uid, b.size, uid)
		case strings.Contains(command, "BODY"):
			_, _ = fmt.Fprintf(conn, "* %d FETCH (UID %d BODY[] ", uid, uid)
			if !b.bodies[uid-1](conn) {
				return
			}
			reply(")")
		}
		reply("%s OK done", tag)
	}
}

// A message that does not arrive whole is never delivered, marked as read or moved: the next
// poll reads it again. One larger than the server said is not read past the limit, and is the
// next connection's to move to the error mailbox, unread. Neither holds back the message after
// it, which arrives.
func TestIMAPTakesOnlyAMessageThatArrivedWhole(t *testing.T) {
	whole := string(mime822("orders@partner.test", "2@partner.test", "Content-Type: application/edifact; name=po.edi", "UNH+1+ORDERS'"))
	half := whole[:len(whole)/2]
	for name, tc := range map[string]struct {
		first   func(conn net.Conn) bool
		tooLong bool
	}{
		"cut in the middle": {func(c net.Conn) bool { _, _ = fmt.Fprintf(c, "{%d}\r\n%s", len(whole), half); return false }, false},
		"silent in the middle": {func(c net.Conn) bool {
			_, _ = fmt.Fprintf(c, "{%d}\r\n%s", len(whole), half)
			wait(c)
			return false
		}, false},
		"silent before the body": {func(c net.Conn) bool { wait(c); return false }, false},
		// 1 GiB announced, for a message the server said was small.
		"far larger than it said": {func(c net.Conn) bool {
			_, _ = fmt.Fprintf(c, "{%d}\r\n", 1<<30)
			for {
				if _, err := io.WriteString(c, whole); err != nil {
					return false
				}
			}
		}, true},
	} {
		t.Run(name, func(t *testing.T) {
			tlsConfig, caFile := testTLS(t)
			ln, port := listen(t, tlsConfig)
			b := &badIMAP{size: len(whole), bodies: []func(net.Conn) bool{tc.first,
				func(c net.Conn) bool { _, _ = fmt.Fprintf(c, "{%d}\r\n%s", len(whole), whole); return true }}}
			script(t, ln, b.serve)
			p, err := NewPoller("mailbox-1", IMAPConfig{Server: Server{Host: "127.0.0.1", Port: port, User: "edi",
				Password: secret.Ref{Env: "MAIL_PASSWORD"}, CAFile: caFile, Timeout: config.Duration(faultTimeout)},
				AllowedSenders: []string{"@partner.test"}, AuthServID: testMX, ErrorMailbox: "Errors", MoveTo: "Processed", MaxMessageSize: 1 << 20}, env)
			if err != nil {
				t.Fatal(err)
			}
			a := &archive.Memory{}
			p.Archive, p.Leases, p.Owner = a, &lease.Memory{}, "r1"
			var delivered []string
			p.Deliver = func(_ context.Context, r Received) error { delivered = append(delivered, r.MessageID); return nil }
			started := time.Now()
			_, err = p.PollOnce(t.Context())
			if took := time.Since(started); took > 30*time.Second {
				t.Errorf("the poll took %v, its timeout is %v", took, faultTimeout)
			}
			if err == nil || !slices.Equal(delivered, []string{"2@partner.test"}) || a.Len() != 1 {
				t.Errorf("delivered %v, %d files stored, %v; want the second message only, and an error", delivered, a.Len(), err)
			}
			if !b.received(`MOVE 2 "Processed"`) {
				t.Errorf("the message that arrived was not put away: %q", b.commands)
			}
			if aside := b.received(`MOVE 1 "Errors"`); aside != tc.tooLong || errors.Is(err, archive.ErrTooLarge) != tc.tooLong {
				t.Errorf("%v, set aside: %v; want so only for a message too large", err, aside)
			}
			if b.received("STORE") || b.received(`MOVE 1 "Processed"`) {
				t.Errorf("a message that did not arrive was put away as done: %q", b.commands)
			}
		})
	}
}

// pollBadIMAP starts a badIMAP and polls it once; delivered has the messages that went through.
func pollBadIMAP(t *testing.T, size int, bodies ...func(conn net.Conn) bool) (b *badIMAP, delivered []string, err error) {
	t.Helper()
	b, p := pollerOfBadIMAP(t, size, &delivered, bodies...)
	_, err = p.PollOnce(t.Context())
	return b, delivered, err
}

func pollerOfBadIMAP(t *testing.T, size int, delivered *[]string, bodies ...func(conn net.Conn) bool) (*badIMAP, *Poller) {
	t.Helper()
	tlsConfig, caFile := testTLS(t)
	ln, port := listen(t, tlsConfig)
	b := &badIMAP{size: size, bodies: bodies}
	script(t, ln, b.serve)
	p, err := NewPoller("mailbox-1", IMAPConfig{Server: Server{Host: "127.0.0.1", Port: port, User: "edi",
		Password: secret.Ref{Env: "MAIL_PASSWORD"}, CAFile: caFile, Timeout: config.Duration(10 * time.Second)},
		AllowedSenders: []string{"@partner.test"}, AuthServID: testMX, MoveTo: "Processed"}, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(_ context.Context, r Received) error { *delivered = append(*delivered, r.MessageID); return nil }
	return b, p
}

func (b *badIMAP) connections() (n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, c := range b.commands {
		if strings.HasPrefix(c, "LOGIN") {
			n++
		}
	}
	return n
}

// A server that cuts every message is not connected to again and again: a poll stops after
// maxCutsPerPoll, and the next one goes on.
func TestIMAPConnectsAgainSoManyTimesAPoll(t *testing.T) {
	cut := func(c net.Conn) bool { _, _ = io.WriteString(c, "{100}\r\nFrom: "); return false }
	b, delivered, err := pollBadIMAP(t, 100, slices.Repeat([]func(net.Conn) bool{cut}, maxCutsPerPoll+4)...)
	if !errors.Is(err, errConnectionLost) || len(delivered) != 0 {
		t.Fatalf("delivered %v, %v; want the connections lost", delivered, err)
	}
	if n := b.connections(); n != maxCutsPerPoll+1 {
		t.Fatalf("%d connections, want %d", n, maxCutsPerPoll+1)
	}
}

// Messages that cut the connection at every poll use up the connections of a poll: they go last in
// the next one, so that the messages after them are read.
func TestIMAPReadsTheMessagesAfterThoseThatCutEveryPoll(t *testing.T) {
	const cuts = maxCutsPerPoll + 4
	whole := string(mime822("orders@partner.test", "after@partner.test", "Content-Type: application/edifact; name=po.edi", "UNH+1+ORDERS'"))
	cut := func(c net.Conn) bool { _, _ = io.WriteString(c, "{100}\r\nFrom: "); return false }
	bodies := append(slices.Repeat([]func(net.Conn) bool{cut}, cuts),
		func(c net.Conn) bool { _, _ = fmt.Fprintf(c, "{%d}\r\n%s", len(whole), whole); return true })
	var delivered []string
	_, p := pollerOfBadIMAP(t, len(whole), &delivered, bodies...)
	for range 2 {
		if _, err := p.PollOnce(t.Context()); !errors.Is(err, errConnectionLost) {
			t.Fatalf("got %v, want the connections lost", err)
		}
	}
	if !slices.Equal(delivered, []string{"after@partner.test"}) {
		t.Fatalf("delivered %q after two polls, want the message that arrives", delivered)
	}
}

// A message the server answers for without its body is an error of that message, on a connection
// that works: the next one goes through it.
func TestIMAPKeepsAConnectionThatAnsweredWithoutABody(t *testing.T) {
	whole := string(mime822("orders@partner.test", "2@partner.test", "Content-Type: application/edifact; name=po.edi", "UNH+1+ORDERS'"))
	b, delivered, err := pollBadIMAP(t, len(whole),
		func(c net.Conn) bool { _, _ = io.WriteString(c, "NIL"); return true },
		func(c net.Conn) bool { _, _ = fmt.Fprintf(c, "{%d}\r\n%s", len(whole), whole); return true })
	if !errors.Is(err, errNoBody) || errors.Is(err, errConnectionLost) || !slices.Equal(delivered, []string{"2@partner.test"}) {
		t.Fatalf("delivered %v, %v; want the second message, and the first without a body", delivered, err)
	}
	if n := b.connections(); n != 1 || b.received(`MOVE 1 "Processed"`) {
		t.Fatalf("%d connections, want one, and the first message left: %q", n, b.commands)
	}
}
