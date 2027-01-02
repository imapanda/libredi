// Package email receives EDI files as email attachments over IMAP and sends them over
// SMTP.
//
// A Poller reads the unseen messages of a mailbox, keeps only those from allowed senders,
// stores each attachment in the archive and hands its reference over, then marks the
// message as seen or moves it. A Sender builds a message with archived files attached and
// submits it, with retries on temporary SMTP failures.
package email

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Connection security modes.
const (
	TLSImplicit = "implicit" // TLS from the first byte (IMAPS 993, SMTPS 465)
	TLSStartTLS = "starttls" // plain connection upgraded with STARTTLS (IMAP 143, submission 587)
	TLSNone     = "none"     // no encryption: for a relay on a private network only
)

// Server holds what IMAP and SMTP endpoints have in common.
type Server struct {
	Host     string          `json:"host"`
	Port     int             `json:"port,omitempty"` // default of the protocol and mode when zero
	User     string          `json:"user,omitempty"`
	Password secret.Ref      `json:"password,omitzero"`
	OAuth2   *OAuth2         `json:"oauth2,omitempty"` // instead of a password, for a server that takes none
	TLS      string          `json:"tls,omitempty"`    // implicit (IMAP default), starttls (SMTP default) or none
	CAFile   string          `json:"caFile,omitempty"` // PEM bundle for a private CA; system roots otherwise
	Timeout  config.Duration `json:"timeout,omitempty"`
}

func (s Server) validate(protocol string, needUser bool) error {
	var errs []error
	if s.Host == "" {
		errs = append(errs, errors.New("host is required"))
	}
	if s.Port < 0 || s.Port > 65535 {
		errs = append(errs, fmt.Errorf("port %d is out of range", s.Port))
	}
	switch s.TLS {
	case "", TLSImplicit, TLSStartTLS:
	case TLSNone:
		if !s.Password.IsZero() || s.OAuth2 != nil {
			errs = append(errs, errors.New("a password needs TLS"))
		}
	default:
		errs = append(errs, fmt.Errorf("tls must be implicit, starttls or none, got %q", s.TLS))
	}
	if needUser && (s.User == "" || s.Password.IsZero() && s.OAuth2 == nil) {
		errs = append(errs, errors.New("user and password are required (or oauth2 instead of the password)"))
	}
	if s.OAuth2 != nil {
		if !s.Password.IsZero() {
			errs = append(errs, errors.New("password and oauth2 are two ways to log in: give one"))
		}
		if s.User == "" || strings.ContainsFunc(s.User, unicode.IsControl) {
			errs = append(errs, errors.New("oauth2 needs user, the address of the mailbox"))
		}
		errs = append(errs, s.OAuth2.validate())
	}
	if !s.Password.IsZero() {
		errs = append(errs, s.Password.Validate())
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("%s %s: %w", protocol, s.Host, err)
	}
	return nil
}

func (s Server) tlsConfig() (*tls.Config, error) {
	c := &tls.Config{ServerName: s.Host, MinVersion: tls.VersionTLS12}
	if s.CAFile != "" {
		pem, err := os.ReadFile(s.CAFile)
		if err != nil {
			return nil, err
		}
		c.RootCAs = x509.NewCertPool()
		if !c.RootCAs.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("no certificate in %s", s.CAFile)
		}
	}
	return c, nil
}

func (s Server) timeout() time.Duration {
	if s.Timeout > 0 {
		return time.Duration(s.Timeout)
	}
	return 30 * time.Second
}

// Allowed reports whether address matches one of the patterns: a full address, or
// "@domain" for every address of a domain. Matching ignores case.
func Allowed(address string, patterns []string) bool {
	address = strings.ToLower(strings.TrimSpace(address))
	at := strings.LastIndexByte(address, '@')
	if at <= 0 {
		return false
	}
	for _, p := range patterns {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == address || (strings.HasPrefix(p, "@") && p == address[at:]) {
			return true
		}
	}
	return false
}

// idleConn bounds every read and write by the idle timeout: a server that stops answering
// makes the next read or write fail instead of blocking the poll or the submission.
type idleConn struct {
	net.Conn
	idle atomic.Int64 // a time.Duration
	cut  atomic.Bool  // a write failed: what it held did not leave whole
}

// wait sets how long the next reads and writes may take.
func (c *idleConn) wait(d time.Duration) { c.idle.Store(int64(d)) }

func (c *idleConn) Read(b []byte) (int, error) {
	_ = c.SetReadDeadline(time.Now().Add(time.Duration(c.idle.Load())))
	return c.Conn.Read(b)
}

func (c *idleConn) Write(b []byte) (int, error) {
	_ = c.SetWriteDeadline(time.Now().Add(time.Duration(c.idle.Load())))
	n, err := c.Conn.Write(b)
	if err != nil {
		c.cut.Store(true)
	}
	return n, err
}

// SetReadDeadline takes an earlier deadline than the idle timeout gives, never a later one: the IMAP
// library sets its own, of 30 s and more, from another goroutine than the one that reads, which
// would otherwise undo the endpoint's timeout in the middle of a read.
func (c *idleConn) SetReadDeadline(t time.Time) error { return c.Conn.SetReadDeadline(c.atMost(t)) }

// SetWriteDeadline is SetReadDeadline for writes.
func (c *idleConn) SetWriteDeadline(t time.Time) error { return c.Conn.SetWriteDeadline(c.atMost(t)) }

// SetDeadline is both.
func (c *idleConn) SetDeadline(t time.Time) error { return c.Conn.SetDeadline(c.atMost(t)) }

func (c *idleConn) atMost(t time.Time) time.Time {
	latest := time.Now().Add(time.Duration(c.idle.Load()))
	if t.IsZero() || t.After(latest) {
		return latest
	}
	return t
}

func dialIdle(ctx context.Context, addr string, timeout time.Duration) (*idleConn, error) {
	conn, err := egress.Dial(ctx, "tcp", addr, timeout) // refuses internal addresses once the policy is set
	if err != nil {
		return nil, err
	}
	c := &idleConn{Conn: conn}
	c.wait(timeout)
	return c, nil
}
