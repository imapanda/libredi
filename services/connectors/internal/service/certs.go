package service

import (
	"crypto/x509"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"

	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
)

// CertCheckConfig sets how often the TLS certificates and SSH host keys of the endpoints
// are checked (#169): every 12 hours unless set.
type CertCheckConfig struct {
	Interval Duration `json:"interval,omitempty"`
	Off      bool     `json:"off,omitempty"`
	// Environment (test or production, production by default) and ConsoleURL are what
	// every alert says: contracts/alerts requires both.
	Environment string `json:"environment,omitempty"`
	ConsoleURL  string `json:"consoleUrl,omitempty"`
}

func pool(caFile string) (*x509.CertPool, error) {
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

func hostPort(host string, port, def int) string {
	if port == 0 {
		port = def
	}
	return net.JoinHostPort(host, strconv.Itoa(port))
}

// certTargets lists what to check for each endpoint; endpoints without TLS or SSH have
// nothing to check.
func certTargets(cfg *Config) ([]certcheck.Target, error) {
	var out []certcheck.Target
	for _, e := range cfg.Endpoints {
		t := certcheck.Target{Endpoint: e.Name, Environment: cfg.EndpointEnvironment(e)}
		var caFile string
		switch {
		case e.SFTP != nil:
			t.Protocol, t.Addr = certcheck.ProtoSSH, hostPort(e.SFTP.Host, e.SFTP.Port, 22)
			// The pin as the transfers read it, so the check asks the server for the same key type.
			pin, err := e.SFTP.HostKeyPin()
			if err != nil {
				return nil, fmt.Errorf("endpoint %s: %w", e.Name, err)
			}
			t.HostKeyFingerprint, t.KnownHostsFile, t.HostKeyAlgorithms = pin.Fingerprint, e.SFTP.KnownHostsFile, pin.Algorithms
		case e.FTP != nil:
			switch e.FTP.TLS {
			case remote.FTPPlaintext:
				continue
			case remote.FTPImplicitTLS:
				t.Protocol, t.Addr = certcheck.ProtoTLS, hostPort(e.FTP.Host, e.FTP.Port, 990)
			default:
				t.Protocol, t.Addr = certcheck.ProtoFTPExplicit, hostPort(e.FTP.Host, e.FTP.Port, 21)
			}
			caFile = e.FTP.CAFile
		case e.Webhook != nil:
			u, err := url.Parse(e.Webhook.URL)
			if err != nil || u.Scheme != "https" {
				continue
			}
			port, _ := strconv.Atoi(u.Port())
			t.Protocol, t.Addr = certcheck.ProtoTLS, hostPort(u.Hostname(), port, 443)
		case e.SMTP != nil:
			switch e.SMTP.TLS {
			case email.TLSNone:
				continue
			case email.TLSImplicit:
				t.Protocol, t.Addr = certcheck.ProtoTLS, hostPort(e.SMTP.Host, e.SMTP.Port, 465)
			default:
				t.Protocol, t.Addr = certcheck.ProtoSMTPStartTLS, hostPort(e.SMTP.Host, e.SMTP.Port, 587)
			}
			caFile = e.SMTP.CAFile
		case e.IMAP != nil:
			switch e.IMAP.TLS {
			case email.TLSNone:
				continue
			case email.TLSStartTLS:
				t.Protocol, t.Addr = certcheck.ProtoIMAPStartTLS, hostPort(e.IMAP.Host, e.IMAP.Port, 143)
			default:
				t.Protocol, t.Addr = certcheck.ProtoTLS, hostPort(e.IMAP.Host, e.IMAP.Port, 993)
			}
			caFile = e.IMAP.CAFile
		default:
			continue
		}
		p, err := pool(caFile)
		if err != nil {
			return nil, fmt.Errorf("endpoint %q: %w", e.Name, err)
		}
		t.RootCAs = p
		out = append(out, t)
	}
	return out, nil
}
