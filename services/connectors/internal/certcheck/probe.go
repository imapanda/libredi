// Package certcheck watches the credentials of the endpoints the connectors talk to: the
// TLS certificates of FTPS servers, webhook receivers and mail servers, before they
// expire, and the SSH host keys of SFTP servers, in case they change (#169).
package certcheck

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-smtp"
	"github.com/jlaffaye/ftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
)

// Protocols a Target can be probed with.
const (
	ProtoTLS          = "tls"           // TLS from the first byte: HTTPS, implicit FTPS, SMTPS, IMAPS
	ProtoFTPExplicit  = "ftp-explicit"  // FTP upgraded with AUTH TLS
	ProtoSMTPStartTLS = "smtp-starttls" // SMTP upgraded with STARTTLS
	ProtoIMAPStartTLS = "imap-starttls" // IMAP upgraded with STARTTLS
	ProtoSSH          = "ssh"           // the host key of an SFTP server
)

// Target is one endpoint to check.
type Target struct {
	Endpoint string // name of the endpoint in the configuration
	// Environment is the endpoint's, which its alerts name; the Checker's when empty.
	Environment string
	Protocol    string
	Addr        string         // host:port
	ServerName  string         // for TLS; the host of Addr when empty
	RootCAs     *x509.CertPool // nil means the system roots
	// For ProtoSSH: the pinned key, as SFTPConfig has it.
	HostKeyFingerprint string
	KnownHostsFile     string
	// HostKeyAlgorithms are asked for, as the transfers do (remote.SFTPConfig.HostKeyPin), so
	// the server presents the pinned key's type; Go's default order when empty.
	HostKeyAlgorithms []string
}

// Finding is what a probe saw.
type Finding struct {
	NotAfter time.Time // the leaf certificate's expiry
	Serial   string    // the leaf certificate's serial, to tell a renewed certificate
	Invalid  error     // the certificate failed verification for another reason than its date
	Expired  bool
	// For ProtoSSH: the fingerprint presented, and whether it differs from the pinned key.
	HostKey        string
	HostKeyChanged bool
}

var errStop = errors.New("certcheck: stop after the host key")

// Probe connects to the target, reads its certificate or host key, and disconnects
// without logging in. Certificates are verified as a real connection would verify them:
// a certificate past its date is reported as expired, any other failure as invalid.
func Probe(ctx context.Context, t Target, timeout time.Duration) (Finding, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if t.Protocol == ProtoSSH {
		return probeSSH(ctx, t)
	}
	host, _, err := net.SplitHostPort(t.Addr)
	if err != nil {
		return Finding{}, err
	}
	var f Finding
	cfg := &tls.Config{ServerName: t.ServerName, RootCAs: t.RootCAs, MinVersion: tls.VersionTLS12,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) > 0 {
				leaf := cs.PeerCertificates[0]
				f.NotAfter, f.Serial = leaf.NotAfter, leaf.SerialNumber.String()
			}
			return nil
		}}
	if cfg.ServerName == "" {
		cfg.ServerName = host
	}
	err = handshake(ctx, t, cfg)
	var invalid x509.CertificateInvalidError
	switch {
	case err == nil:
		return f, nil
	case errors.As(err, &invalid) && invalid.Reason == x509.Expired:
		f.Expired, f.NotAfter, f.Serial = true, invalid.Cert.NotAfter, invalid.Cert.SerialNumber.String()
		return f, nil
	case isVerification(err):
		f.Invalid = err
		return f, nil
	default:
		return Finding{}, err
	}
}

func isVerification(err error) bool {
	var unknown x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	var verify *tls.CertificateVerificationError
	return errors.As(err, &unknown) || errors.As(err, &hostname) || errors.As(err, &invalid) || errors.As(err, &verify)
}

func handshake(ctx context.Context, t Target, cfg *tls.Config) error {
	if t.Protocol == ProtoTLS {
		raw, err := egress.Dial(ctx, "tcp", t.Addr, 0)
		if err != nil {
			return err
		}
		conn := tls.Client(raw, cfg)
		err = conn.HandshakeContext(ctx)
		_ = conn.Close()
		return err
	}
	conn, err := egress.Dial(ctx, "tcp", t.Addr, 0)
	if err != nil {
		return err
	}
	conn = replies.Limit(conn, replies.Reply)
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	defer func() { _ = conn.Close() }()
	switch t.Protocol {
	case ProtoSMTPStartTLS:
		c, err := smtp.NewClientStartTLS(conn, cfg)
		if err != nil {
			return err
		}
		defer func() { _ = c.Close() }()
		return c.Noop() // the TLS handshake runs on the first command
	case ProtoIMAPStartTLS:
		c, err := imapclient.NewStartTLS(conn, &imapclient.Options{TLSConfig: cfg})
		if err != nil {
			return err
		}
		defer func() { _ = c.Close() }()
		return c.Noop().Wait() // the TLS handshake runs on the first command
	case ProtoFTPExplicit:
		c, err := ftp.Dial(t.Addr, ftp.DialWithDialFunc(func(string, string) (net.Conn, error) { return conn, nil }),
			ftp.DialWithExplicitTLS(cfg))
		if err != nil {
			return err
		}
		defer func() { _ = c.Quit() }()
		return c.NoOp() // the TLS handshake runs on the first command
	default:
		return fmt.Errorf("certcheck: unknown protocol %q", t.Protocol)
	}
}

func probeSSH(ctx context.Context, t Target) (Finding, error) {
	var check ssh.HostKeyCallback
	switch {
	case t.HostKeyFingerprint != "":
		check = func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if subtle.ConstantTimeCompare([]byte(ssh.FingerprintSHA256(key)), []byte(t.HostKeyFingerprint)) != 1 {
				return errors.New("mismatch")
			}
			return nil
		}
	case t.KnownHostsFile != "":
		var err error
		if check, err = knownhosts.New(t.KnownHostsFile); err != nil {
			return Finding{}, err
		}
	default:
		return Finding{}, errors.New("certcheck: no pinned host key")
	}
	f, err := readHostKey(ctx, t, t.HostKeyAlgorithms, check)
	if err != nil && len(t.HostKeyAlgorithms) > 0 && strings.Contains(err.Error(), "no common algorithm for host key") {
		// The server has no key of the pinned type any more: read the one it presents by
		// default, which the pin refuses, so the change is alerted.
		f, err = readHostKey(ctx, t, nil, check)
	}
	return f, err
}

func readHostKey(ctx context.Context, t Target, algorithms []string, check ssh.HostKeyCallback) (Finding, error) {
	var f Finding
	cfg := &ssh.ClientConfig{User: "libredi-certcheck", HostKeyAlgorithms: algorithms, HostKeyCallback: func(host string, remote net.Addr, key ssh.PublicKey) error {
		f.HostKey = ssh.FingerprintSHA256(key)
		f.HostKeyChanged = check(host, remote, key) != nil
		return errStop // never authenticate: the key is all this check needs
	}}
	conn, err := egress.Dial(ctx, "tcp", t.Addr, 0)
	if err != nil {
		return Finding{}, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	_, _, _, err = ssh.NewClientConn(conn, t.Addr, cfg)
	_ = conn.Close()
	if f.HostKey == "" {
		return Finding{}, fmt.Errorf("certcheck: no host key read: %w", err)
	}
	return f, nil
}
