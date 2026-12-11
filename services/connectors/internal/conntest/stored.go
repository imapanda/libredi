package conntest

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/service"
)

// Opener opens the secret stored in a field of an endpoint (sealedstore.Store).
type Opener interface {
	Open(ctx context.Context, endpointID, field string) ([]byte, error)
}

// Destination is where an endpoint connects, and how: the only place, account and protection
// a stored secret may be sent with. A request that changes any of them (another user, TLS
// turned off, another CA, another pinned host key) is refused.
type Destination struct {
	Kind string // sftp, ftp, imap, smtp or webhook
	// Scheme is the URL scheme of a webhook.
	Scheme string
	Host   string
	Port   int
	User   string
	// Security is the effective protection: "ssh", or the TLS mode with its default applied.
	Security string
	CAFile   string
	// HostKey is what pins the SSH host key: fingerprint, known hosts file and algorithms.
	HostKey string
}

// asciiHost is a host name for comparison: ASCII letters in lower case, without a final
// dot; false for a name with other characters, which Unicode case folding could make look
// like another (the Kelvin sign and "k").
func asciiHost(host string) (string, bool) {
	host = strings.TrimSuffix(host, ".")
	for i := range len(host) {
		if host[i] >= 0x80 {
			return "", false
		}
	}
	return strings.ToLower(host), host != ""
}

// same reports whether two destinations are the same place, reached the same way.
func (d Destination) same(o Destination) bool {
	a, okA := asciiHost(d.Host)
	b, okB := asciiHost(o.Host)
	return okA && okB && a == b && d.Kind == o.Kind && d.Scheme == o.Scheme && d.Port == o.Port &&
		d.User == o.User && d.Security == o.Security && d.CAFile == o.CAFile && d.HostKey == o.HostKey
}

func sftpDestination(c remote.SFTPConfig) Destination {
	return Destination{Kind: service.KindSFTP, Host: c.Host, Port: sftpPort(c.Port), User: c.User,
		Security: "ssh", HostKey: strings.Join([]string{c.HostKeyFingerprint, c.KnownHostsFile,
			strings.Join(c.HostKeyAlgorithms, ",")}, "\n")}
}

func ftpDestination(c remote.FTPConfig) Destination {
	security := c.TLS
	if security == "" {
		security = remote.FTPExplicitTLS
	}
	return Destination{Kind: service.KindFTP, Host: c.Host, Port: ftpPort(c.Port, c.TLS), User: c.User,
		Security: security, CAFile: c.CAFile}
}

func imapDestination(s email.Server) Destination {
	security := s.TLS
	if security == "" {
		security = email.TLSImplicit
	}
	return Destination{Kind: service.KindIMAP, Host: s.Host, Port: imapPort(s.Port, s.TLS), User: s.User,
		Security: security, CAFile: s.CAFile}
}

func smtpDestination(s email.Server) Destination {
	security := s.TLS
	if security == "" {
		security = email.TLSStartTLS
	}
	return Destination{Kind: service.KindSMTP, Host: s.Host, Port: s.Port, User: s.User,
		Security: security, CAFile: s.CAFile}
}

func sftpPort(port int) int {
	if port == 0 {
		return 22
	}
	return port
}

func ftpPort(port int, tls string) int {
	switch {
	case port != 0:
		return port
	case tls == remote.FTPImplicitTLS:
		return 990
	}
	return 21
}

func imapPort(port int, tls string) int {
	if port != 0 {
		return port
	}
	if tls == email.TLSStartTLS || tls == email.TLSNone {
		return 143
	}
	return 993
}

// webhookDestination is the destination of a webhook URL; false when it is not an http(s) URL.
func webhookDestination(raw string) (Destination, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return Destination{}, false
	}
	port, _ := strconv.Atoi(u.Port())
	if port == 0 {
		port = map[string]int{"https": 443, "http": 80}[u.Scheme]
	}
	return Destination{Kind: service.KindWebhook, Scheme: u.Scheme, Host: u.Hostname(), Port: port}, true
}

// DestinationsFrom maps the id of each endpoint of the configuration that has one to the
// destination its configuration gives it.
func DestinationsFrom(cfg *service.Config) map[string]Destination {
	out := map[string]Destination{}
	for _, e := range cfg.Endpoints {
		if d, ok := destinationOf(e); ok && e.ID != "" {
			out[e.ID] = d
		}
	}
	return out
}

// destinationOf is where, and how, the configuration has an endpoint connect; false for an
// endpoint that connects nowhere (a drop folder).
func destinationOf(e service.Endpoint) (Destination, bool) {
	switch {
	case e.SFTP != nil:
		return sftpDestination(*e.SFTP), true
	case e.FTP != nil:
		return ftpDestination(*e.FTP), true
	case e.IMAP != nil:
		return imapDestination(e.IMAP.Server), true
	case e.SMTP != nil:
		return smtpDestination(e.SMTP.Server), true
	case e.Webhook != nil:
		return webhookDestination(e.Webhook.URL)
	}
	return Destination{}, false
}

// EnvDestinationsFrom maps each environment variable the endpoints of the configuration name
// to where, and how, those endpoints connect: the only places a connection test may send its
// value. The configuration holds the endpoints of every environment: without this, a test of
// an endpoint made in one environment could send the secret of another environment's partner
// to a server of its choice.
func EnvDestinationsFrom(cfg *service.Config) map[string][]Destination {
	out := map[string][]Destination{}
	for _, e := range cfg.Endpoints {
		d, ok := destinationOf(e)
		for _, name := range secret.EnvNames(e) {
			if !ok {
				// Named by an endpoint that connects nowhere: no test may send it anywhere.
				out[name] = append(out[name], Destination{Kind: "none"})
				continue
			}
			out[name] = append(out[name], d)
		}
	}
	return out
}

// Configure sets, from the connectors' configuration, the secrets and files a test may read:
// the variables of the endpoints for their own destinations only, the prefixes and folders of
// connectionTest. The stored secrets (Opener, Endpoints) are set apart, with the store.
func (t *Tester) Configure(cfg *service.Config) {
	t.EnvDestinations = EnvDestinationsFrom(cfg)
	if cfg.ConnectionTest != nil {
		t.AllowedDirs = cfg.ConnectionTest.AllowedDirs
		t.AllowedEnvPrefixes = cfg.ConnectionTest.AllowedEnvPrefixes
	}
}

var endpointIDPattern = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

// errStored refuses a stored secret in a test request. One text for every reason, so that a
// request learns nothing about the endpoints or their secrets.
var errStored = fmt.Errorf("%w: a stored secret of the test cannot be used for this request", ErrBadRequest)

// openStored opens the stored secrets of the request's settings v (a pointer), for a test of
// dest. A stored secret is only ever sent where the configuration of the connectors sends
// it: the request must name an endpoint the configuration knows by its id, and the
// destination of the request must be that endpoint's. Otherwise the request is refused (400).
// A secret that cannot be opened is the failed authentication step SECRET_UNAVAILABLE, and
// ok is false.
func (t *Tester) openStored(r *run, req Request, v any, dest Destination) (ok bool, err error) {
	if len(secret.StoredFields(v)) == 0 {
		return true, nil
	}
	if t.Opener == nil || !endpointIDPattern.MatchString(req.EndpointID) {
		return false, errStored
	}
	if configured, known := t.Endpoints[req.EndpointID]; !known || !configured.same(dest) {
		return false, errStored
	}
	if err := secret.OpenStored(v, func(field string) ([]byte, error) {
		return t.Opener.Open(r.ctx, req.EndpointID, field)
	}); err != nil {
		r.secretStep(err)
		return false, nil
	}
	return true, nil
}
