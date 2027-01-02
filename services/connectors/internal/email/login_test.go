package email

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// A cut connection or a temporary refusal while logging in is tried again at the next poll
// (#596): only refused credentials stop the poller (TestIMAPRunStopsOnAFailedLogin).
func TestIMAPTriesALoginAgainAfterATemporaryFailure(t *testing.T) {
	for name, answer := range map[string]string{
		"connection cut during LOGIN": "",
		"NO [UNAVAILABLE]":            "NO [UNAVAILABLE] Temporary authentication failure.",
		"NO [LIMIT]":                  "NO [LIMIT] Too many simultaneous connections",
		"NO [INUSE]":                  "NO [INUSE] Mailbox in use",
		"BYE":                         "BYE Server shutting down",
	} {
		t.Run(name, func(t *testing.T) {
			tlsConfig, caFile := testTLS(t)
			ln, port := listen(t, tlsConfig)
			var conns, logins atomic.Int32
			go func() {
				for {
					c, err := ln.Accept()
					if err != nil {
						return
					}
					n := conns.Add(1)
					go func() {
						defer func() { _ = c.Close() }()
						_, _ = c.Write([]byte("* OK [CAPABILITY IMAP4rev1] ready\r\n"))
						r := bufio.NewReader(c)
						for {
							line, err := r.ReadString('\n')
							if err != nil {
								return
							}
							tag, rest, _ := strings.Cut(strings.TrimSpace(line), " ")
							switch {
							case strings.HasPrefix(strings.ToUpper(rest), "LOGIN") && n == 1:
								if answer == "" {
									return // the connection is cut during LOGIN
								}
								if strings.HasPrefix(answer, "BYE") {
									_, _ = c.Write([]byte("* " + answer + "\r\n"))
									return
								}
								_, _ = c.Write([]byte(tag + " " + answer + "\r\n"))
							case strings.HasPrefix(strings.ToUpper(rest), "LOGIN"):
								logins.Add(1)
								_, _ = c.Write([]byte(tag + " OK logged in\r\n"))
							default:
								_, _ = c.Write([]byte(tag + " NO not in this fake\r\n"))
							}
						}
					}()
				}
			}()
			p, err := NewPoller("mailbox-1", IMAPConfig{
				Server: Server{Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "MAIL_PASSWORD"},
					CAFile: caFile, Timeout: config.Duration(5 * time.Second)},
				AllowedSenders: []string{"@partner.test"}, AuthServID: testMX}, env)
			if err != nil {
				t.Fatal(err)
			}
			p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
			p.Deliver = func(context.Context, Received) error { return nil }
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			var first error
			done := make(chan error, 1)
			go func() {
				done <- p.Run(ctx, 20*time.Millisecond, func(err error) {
					if first == nil {
						first = err
					}
					if logins.Load() > 0 {
						cancel() // logged in at a later poll: the poller went on
					}
				})
			}()
			err = <-done
			if retry.IsPermanent(err) || logins.Load() == 0 {
				t.Fatalf("Run stopped after %d connection(s), %d login(s): %v (first error: %v)", conns.Load(), logins.Load(), err, first)
			}
			if first == nil || retry.IsPermanent(first) {
				t.Errorf("first error %v: want a temporary one", first)
			}
		})
	}
}

func TestIMAPLoginErrors(t *testing.T) {
	no := func(code imap.ResponseCode) error {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: code, Text: "refused"}
	}
	for _, c := range []struct {
		name      string
		err       error
		permanent bool
	}{
		{"plain NO, as most servers answer a wrong password", no(""), true},
		{"AUTHENTICATIONFAILED", no(imap.ResponseCodeAuthenticationFailed), true},
		{"AUTHORIZATIONFAILED", no(imap.ResponseCodeAuthorizationFailed), true},
		{"EXPIRED", no(imap.ResponseCodeExpired), true},
		{"a code that does not say it is temporary", no(imap.ResponseCodeAlert), true},
		{"UNAVAILABLE", no(imap.ResponseCodeUnavailable), false},
		{"LIMIT", no(imap.ResponseCodeLimit), false},
		{"INUSE", no(imap.ResponseCodeInUse), false},
		{"SERVERBUG", no(imap.ResponseCodeServerBug), false},
		{"BAD", &imap.Error{Type: imap.StatusResponseTypeBad, Text: "try later"}, false},
		{"a cut connection", io.ErrUnexpectedEOF, false},
	} {
		err := loginError("imap.partner.test", c.err)
		if retry.IsPermanent(err) != c.permanent || !errors.Is(err, c.err) {
			t.Errorf("%s: %v, permanent %v", c.name, err, retry.IsPermanent(err))
		}
	}
}

// A certificate that fails verification is said to be that, whichever way the mailbox logs in and the
// connection is secured: the service checks it and alerts. Nothing was given to the server, and the next
// poll tries again.
func TestIMAPSaysThatACertificateIsRefused(t *testing.T) {
	tlsConfig, _ := testTLS(t)
	for _, mode := range []string{TLSImplicit, TLSStartTLS} {
		for _, withToken := range []bool{false, true} {
			var clear *tls.Config // the listener's, for a connection that is secured after the greeting
			if mode == TLSImplicit {
				clear = tlsConfig
			}
			ln, port := listen(t, clear)
			go func() {
				for {
					c, err := ln.Accept()
					if err != nil {
						return
					}
					go func() {
						defer func() { _ = c.Close() }()
						if mode == TLSStartTLS {
							_, _ = io.WriteString(c, "* OK [CAPABILITY IMAP4rev1 STARTTLS] ready\r\n")
							line, _ := bufio.NewReader(c).ReadString('\n')
							tag, _, _ := strings.Cut(line, " ")
							_, _ = io.WriteString(c, tag+" OK go on\r\n")
							c = tls.Server(c, tlsConfig)
						}
						if got, _ := io.ReadAll(c); len(got) != 0 {
							t.Errorf("%s: the server was given %q", mode, got)
						}
					}()
				}
			}()
			p := pollerOf(port)
			p.Config.TLS = mode
			if withToken {
				p.tokens = (&tokenServer{}).start(t)
			}
			_, err := p.PollOnce(t.Context())
			if !errors.As(err, new(*tls.CertificateVerificationError)) || retry.IsPermanent(err) || errors.As(err, new(loginFailed)) {
				t.Errorf("%s, token %v: %v (permanent %v)", mode, withToken, err, retry.IsPermanent(err))
			}
		}
	}
}

// A server that keeps cutting the connection at LOGIN, as some answer a wrong password, is
// tried again less and less often, not at every interval.
func TestIMAPWaitsLongerAfterEachFailedLogin(t *testing.T) {
	tlsConfig, caFile := testTLS(t)
	ln, port := listen(t, tlsConfig)
	var conns atomic.Int32
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			conns.Add(1)
			go func() {
				defer func() { _ = c.Close() }()
				_, _ = c.Write([]byte("* OK [CAPABILITY IMAP4rev1] ready\r\n"))
				_, _ = bufio.NewReader(c).ReadString('\n') // LOGIN: cut
			}()
		}
	}()
	p, err := NewPoller("mailbox-1", IMAPConfig{
		Server: Server{Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "MAIL_PASSWORD"},
			CAFile: caFile, Timeout: config.Duration(5 * time.Second)},
		AllowedSenders: []string{"@partner.test"}, AuthServID: testMX}, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	ctx, cancel := context.WithTimeout(t.Context(), 700*time.Millisecond)
	defer cancel()
	if err := p.Run(ctx, 10*time.Millisecond, nil); err != nil {
		t.Fatalf("Run stopped: %v", err)
	}
	// 10, 20, 40, 80, 160 and 320 ms: about 7 logins in 700 ms, against 70 at every interval.
	if n := conns.Load(); n < 3 || n > 12 {
		t.Errorf("%d logins in 700 ms with an interval of 10 ms", n)
	}
}

func TestIMAPLoginBackoff(t *testing.T) {
	for _, c := range []struct {
		interval time.Duration
		failures int
		want     time.Duration
	}{
		{time.Minute, 1, time.Minute},
		{time.Minute, 2, 2 * time.Minute},
		{time.Minute, 4, 8 * time.Minute},
		{time.Minute, 7, time.Hour},
		{time.Minute, 1000, time.Hour},
		{2 * time.Hour, 5, 2 * time.Hour},
	} {
		if got := loginBackoff(c.interval, c.failures); got != c.want {
			t.Errorf("%v after %d failures: %v, want %v", c.interval, c.failures, got, c.want)
		}
	}
}

// A mailbox that refuses the login rests for every replica, and not only until the next interval.
func TestARefusedLoginRestsTheMailbox(t *testing.T) {
	p := &Poller{RefusedPause: time.Hour}
	refused := retry.Permanent(errors.New("NO [AUTHENTICATIONFAILED]"))
	if got := p.waitAfter(refused, 5*time.Minute); got != time.Hour {
		t.Errorf("waits %v", got)
	}
	if got := p.waitAfter(refused, 24*time.Hour); got != 24*time.Hour {
		t.Errorf("a mailbox read once a day waits %v", got)
	}
}
