package email

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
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
				AllowedSenders: []string{"@partner.test"}}, env)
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
		{"a refused certificate", &tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}, true},
	} {
		err := loginError("imap.partner.test", c.err)
		if retry.IsPermanent(err) != c.permanent || !errors.Is(err, c.err) {
			t.Errorf("%s: %v, permanent %v", c.name, err, retry.IsPermanent(err))
		}
	}
}
