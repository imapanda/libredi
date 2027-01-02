package conntest

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/textproto"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-smtp"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// tlsStep probes the certificate of target through a verified handshake.
func (r *run) tlsStep(target certcheck.Target, now time.Time) bool {
	return r.step("tls", func(s *Step) string {
		deadline, _ := r.ctx.Deadline()
		f, err := certcheck.Probe(r.ctx, target, time.Until(deadline))
		if errors.Is(err, replies.ErrTooLong) {
			return replies.Code
		}
		if err != nil {
			// A mail relay that refuses the session in its greeting, before STARTTLS.
			var reply *smtp.SMTPError
			if errors.As(err, &reply) && (reply.Code == 421 || reply.Code == 554) {
				return "SESSION_REFUSED"
			}
			return timeoutOr(r.ctx, "TLS_FAILED")
		}
		if !f.NotAfter.IsZero() {
			notAfter, days := f.NotAfter.UTC(), int(f.NotAfter.Sub(now).Hours()/24)
			s.CertificateNotAfter, s.DaysLeft = &notAfter, &days
		}
		switch {
		case f.Expired:
			return "TLS_EXPIRED"
		case f.Invalid != nil:
			return "TLS_UNTRUSTED"
		}
		return ""
	})
}

func rootCAs(caFile string) (*x509.CertPool, error) {
	if caFile == "" {
		return nil, nil
	}
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	p := x509.NewCertPool()
	if !p.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("no certificate in %s", caFile)
	}
	return p, nil
}

// secretStep reports a secret that cannot be read, before any network step.
func (r *run) secretStep(err error) {
	r.step("authentication", func(*Step) string { return "SECRET_UNAVAILABLE" })
	_ = err
}

func (t *Tester) sftp(r *run, req Request) error {
	var s struct {
		remote.SFTPConfig
		Dir string `json:"dir"`
	}
	if err := decode(req.Settings, &s); err != nil {
		return err
	}
	if err := s.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrBadRequest, err)
	}
	if ok, err := t.openStored(r, req, &s, sftpDestination(s.SFTPConfig)); err != nil || !ok {
		return err
	}
	checked, err := t.sftpConfig(s.SFTPConfig, req.EndpointID)
	if err != nil {
		return err
	}
	cfg, _, err := checked.ClientConfig(t.Getenv)
	if err != nil {
		r.secretStep(err)
		return nil
	}
	port := sftpPort(s.Port)
	conn := r.network(s.Host, port)
	if conn == nil {
		return nil
	}
	defer func() { _ = conn.Close() }()
	if d, ok := r.ctx.Deadline(); ok {
		_ = conn.SetDeadline(d)
	}
	// The host key and the authentication are one handshake; record the key's verdict.
	var presented string
	var keyErr error
	check := cfg.HostKeyCallback
	cfg.HostKeyCallback = func(host string, addr net.Addr, key ssh.PublicKey) error {
		presented = ssh.FingerprintSHA256(key)
		keyErr = check(host, addr, key)
		return keyErr
	}
	var sshConn ssh.Conn
	var chans <-chan ssh.NewChannel
	var reqs <-chan *ssh.Request
	keyOK := r.step("ssh-host-key", func(st *Step) string {
		sshConn, chans, reqs, err = ssh.NewClientConn(conn, net.JoinHostPort(s.Host, strconv.Itoa(port)), cfg)
		st.HostKeyFingerprint = presented
		switch {
		case presented == "" && err != nil:
			return timeoutOr(r.ctx, "SSH_FAILED")
		case keyErr != nil:
			return "HOST_KEY_MISMATCH"
		}
		return ""
	})
	if !keyOK {
		return nil
	}
	// The handshake above authenticated too; its outcome is reported as its own step.
	if !r.step("authentication", func(*Step) string {
		if err != nil {
			if strings.Contains(err.Error(), "unable to authenticate") {
				return "AUTHENTICATION_FAILED"
			}
			return timeoutOr(r.ctx, "SSH_FAILED")
		}
		return ""
	}) {
		return nil
	}
	client := ssh.NewClient(sshConn, chans, reqs)
	// Close the connection itself when done: a polite SFTP close could wait on a server
	// that never answers, past the time the test has.
	defer func() { _ = conn.Close() }()
	sc, err := sftp.NewClient(client)
	if err != nil {
		r.step("list", func(*Step) string { return "LIST_FAILED" })
		return nil
	}
	dir := s.Dir
	if dir == "" {
		dir = "."
	}
	if !r.step("list", func(st *Step) string {
		infos, err := sc.ReadDir(dir)
		if err != nil {
			return fsCode(err, "LIST_FAILED")
		}
		n := 0
		for _, fi := range infos {
			if fi.Mode().IsRegular() {
				n++
			}
		}
		st.FileCount = intPtr(n)
		return ""
	}) || !req.Write {
		return nil
	}
	r.step("write", func(*Step) string {
		name := path.Join(dir, testName())
		f, err := sc.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return fsCode(err, "WRITE_FAILED")
		}
		_, werr := f.Write([]byte("libredi connection test\n"))
		if err := errors.Join(werr, f.Close(), sc.Remove(name)); err != nil {
			return fsCode(err, "WRITE_FAILED")
		}
		return ""
	})
	return nil
}

func (t *Tester) ftp(r *run, req Request) error {
	var s struct {
		remote.FTPConfig
		Dir string `json:"dir"`
	}
	if err := decode(req.Settings, &s); err != nil {
		return err
	}
	if err := s.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrBadRequest, err)
	}
	if ok, err := t.openStored(r, req, &s, ftpDestination(s.FTPConfig)); err != nil || !ok {
		return err
	}
	cfg, err := t.ftpConfig(s.FTPConfig, req.EndpointID)
	if err != nil {
		return err
	}
	if d, ok := r.ctx.Deadline(); ok {
		cfg.Timeout = config.Duration(time.Until(d))
	}
	dial, err := cfg.Dialer(t.Getenv)
	if err != nil {
		r.secretStep(err)
		return nil
	}
	port := ftpPort(s.Port, s.TLS)
	conn := r.network(s.Host, port)
	if conn == nil {
		return nil
	}
	_ = conn.Close()
	if s.TLS != remote.FTPPlaintext {
		pool, err := rootCAs(cfg.CAFile)
		if err != nil {
			return fmt.Errorf("%w: caFile: %v", ErrBadRequest, err)
		}
		proto := certcheck.ProtoFTPExplicit
		if s.TLS == remote.FTPImplicitTLS {
			proto = certcheck.ProtoTLS
		}
		if !r.tlsStep(certcheck.Target{Protocol: proto, Addr: net.JoinHostPort(s.Host, strconv.Itoa(port)), RootCAs: pool}, time.Now()) {
			return nil
		}
	}
	var session remote.Session
	if !r.step("authentication", func(*Step) string {
		session, err = dial(r.ctx)
		if err == nil {
			return ""
		}
		var reply *textproto.Error
		if errors.As(err, &reply) && reply.Code == 530 {
			return "AUTHENTICATION_FAILED"
		}
		return connectFailure(r.ctx, err)
	}) {
		return nil
	}
	defer func() { _ = session.Close() }()
	// The idle timeout of the session starts again at every answer: the time of the test does not.
	defer context.AfterFunc(r.ctx, func() { _ = session.Close() })()
	dir := s.Dir
	if dir == "" {
		dir = "/"
	}
	if !r.step("list", func(st *Step) string {
		entries, err := session.List(dir)
		if err != nil {
			return fsCode(err, "LIST_FAILED")
		}
		n := 0
		for _, e := range entries {
			if !e.Dir {
				n++
			}
		}
		st.FileCount = intPtr(n)
		return ""
	}) || !req.Write {
		return nil
	}
	r.step("write", func(*Step) string {
		name := path.Join(dir, testName())
		w, err := session.Create(name)
		if err != nil {
			return fsCode(err, "WRITE_FAILED")
		}
		_, werr := w.Write([]byte("libredi connection test\n"))
		if err := errors.Join(werr, w.Close(), session.Remove(name)); err != nil {
			return fsCode(err, "WRITE_FAILED")
		}
		return ""
	})
	return nil
}

// webhook checks that the receiver is reachable and its certificate valid; it posts
// nothing, since a test request would reach the ERP as a delivery.
// Its settings are those of the configuration: the secret may be named, and is not opened.
func (t *Tester) webhook(r *run, req Request) error {
	var s webhook.Config
	if err := decode(req.Settings, &s); err != nil {
		return err
	}
	u, err := url.Parse(s.URL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return fmt.Errorf("%w: url must be an http or https URL", ErrBadRequest)
	}
	port, _ := strconv.Atoi(u.Port())
	if port == 0 {
		port = map[string]int{"https": 443, "http": 80}[u.Scheme]
	}
	conn := r.network(u.Hostname(), port)
	if conn == nil {
		return nil
	}
	_ = conn.Close()
	if u.Scheme == "https" {
		r.tlsStep(certcheck.Target{Protocol: certcheck.ProtoTLS, Addr: net.JoinHostPort(u.Hostname(), strconv.Itoa(port))}, time.Now())
	}
	return nil
}

// mailbox checks an IMAP mailbox: TLS, login, and the number of messages in it.
func (t *Tester) mailbox(r *run, req Request) error {
	var s struct {
		email.Server
		Mailbox string `json:"mailbox"`
	}
	if err := decode(req.Settings, &s); err != nil {
		return err
	}
	if s.Host == "" || s.User == "" || s.Password.Validate() != nil {
		return fmt.Errorf("%w: mailbox needs host, user and password", ErrBadRequest)
	}
	if ok, err := t.openStored(r, req, &s, imapDestination(s.Server)); err != nil || !ok {
		return err
	}
	ref, err := t.allowRef(s.Password, req.EndpointID, imapDestination(s.Server))
	if err != nil {
		return err
	}
	caFile, err := t.optionalPath(s.CAFile)
	if err != nil {
		return err
	}
	password, err := ref.Resolve(t.Getenv)
	if err != nil {
		r.secretStep(err)
		return nil
	}
	port := imapPort(s.Port, s.TLS)
	addr := net.JoinHostPort(s.Host, strconv.Itoa(port))
	conn := r.network(s.Host, port)
	if conn == nil {
		return nil
	}
	_ = conn.Close()
	pool, err := rootCAs(caFile)
	if err != nil {
		return fmt.Errorf("%w: caFile: %v", ErrBadRequest, err)
	}
	if s.TLS != email.TLSNone {
		proto := certcheck.ProtoTLS
		if s.TLS == email.TLSStartTLS {
			proto = certcheck.ProtoIMAPStartTLS
		}
		if !r.tlsStep(certcheck.Target{Protocol: proto, Addr: addr, RootCAs: pool}, time.Now()) {
			return nil
		}
	}
	var client *imapclient.Client
	if !r.step("authentication", func(*Step) string {
		raw, err := egress.Dial(r.ctx, "tcp", addr, 0)
		if err != nil {
			return connectFailure(r.ctx, err)
		}
		raw = r.limit(raw, replies.Reply)
		if d, ok := r.ctx.Deadline(); ok {
			_ = raw.SetDeadline(d)
		}
		tlsCfg := &tls.Config{ServerName: s.Host, RootCAs: pool, MinVersion: tls.VersionTLS12}
		options := &imapclient.Options{TLSConfig: tlsCfg}
		switch s.TLS {
		case email.TLSStartTLS:
			if client, err = imapclient.NewStartTLS(raw, options); err != nil {
				_ = raw.Close()
				return "TLS_FAILED"
			}
		case email.TLSNone:
			client = imapclient.New(raw, options)
		default:
			client = imapclient.New(tls.Client(raw, tlsCfg), options)
		}
		if err := client.Login(s.User, string(password)).Wait(); err != nil {
			return timeoutOr(r.ctx, "AUTHENTICATION_FAILED")
		}
		return ""
	}) {
		if client != nil {
			_ = client.Close()
		}
		return nil
	}
	defer func() { _ = client.Close() }()
	mailbox := s.Mailbox
	if mailbox == "" {
		mailbox = "INBOX"
	}
	r.step("list", func(st *Step) string {
		// EXAMINE: what a check reads stays unread, and nothing else changes in the mailbox.
		data, err := client.Select(mailbox, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			return timeoutOr(r.ctx, "FOLDER_MISSING")
		}
		st.FileCount = intPtr(int(data.NumMessages))
		return ""
	})
	return nil
}
