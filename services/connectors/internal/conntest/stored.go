package conntest

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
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
	// Scheme is the URL scheme of a webhook, and Path its path and query: a secret of a webhook
	// goes to that URL only, never to another path of the same server.
	Scheme string
	Path   string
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
	return okA && okB && a == b && d.Kind == o.Kind && d.Scheme == o.Scheme && d.Path == o.Path && d.Port == o.Port &&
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
	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	return Destination{Kind: service.KindWebhook, Scheme: u.Scheme, Host: u.Hostname(), Port: port, Path: path}, true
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

// Pin is where a secret of an endpoint of the configuration may be used by a connection test:
// for a test of that endpoint (its id, the api's), connecting where, and as, it does.
type Pin struct {
	ID   string
	Dest Destination
}

// Pins are the secrets the configuration names, by environment variable and by file (as the
// configuration writes it), each with the endpoints that use it, and the drop folders of its
// endpoints. The configuration holds the endpoints of every environment, and an endpoint's id
// belongs to one: a test of an endpoint uses that endpoint's secrets and folder only, never
// those of another endpoint, of its environment or another. The secrets of the service itself
// (its intake token, its database, the SFTP gateway's) are pinned to nothing.
type Pins struct {
	Envs  map[string][]Pin
	Files map[string][]Pin
	// Dirs are the drop folders, for a test of their endpoint (Dest is not compared).
	Dirs map[string][]Pin
}

// PinsFrom gives the pins of the configuration. An endpoint without an id, or that connects
// nowhere, pins its secrets to nothing: no test may use them.
func PinsFrom(cfg *service.Config) Pins {
	pins := Pins{Envs: map[string][]Pin{}, Files: map[string][]Pin{}, Dirs: map[string][]Pin{}}
	for _, e := range cfg.Endpoints {
		d, ok := destinationOf(e)
		pin := Pin{ID: e.ID, Dest: d}
		if !ok {
			pin = Pin{}
		}
		for _, name := range secret.EnvNames(e) {
			pins.Envs[name] = append(pins.Envs[name], pin)
		}
		for _, file := range secret.FileNames(e) {
			pins.Files[file] = append(pins.Files[file], pin)
		}
		if e.Folder != nil && e.Folder.Dir != "" {
			pins.Dirs[e.Folder.Dir] = append(pins.Dirs[e.Folder.Dir], Pin{ID: e.ID})
		}
	}
	// The other secrets of the configuration are the service's: no test may use them.
	for _, name := range secret.EnvNames(cfg) {
		if _, named := pins.Envs[name]; !named {
			pins.Envs[name] = []Pin{{}}
		}
	}
	for _, file := range secret.FileNames(cfg) {
		if _, named := pins.Files[file]; !named {
			pins.Files[file] = []Pin{{}}
		}
	}
	return pins
}

// RefuseFile pins a secret file of the service, such as the file of its service secret, to
// nothing: no test may read it.
func (t *Tester) RefuseFile(file string) {
	if file == "" {
		return
	}
	if t.Pins.Files == nil {
		t.Pins.Files = map[string][]Pin{}
	}
	t.Pins.Files[file] = append(t.Pins.Files[file], Pin{})
}

// pinsOf are the pins of the file or folder a test reads (resolved: its links followed),
// whatever name the test or the configuration gives it: another spelling, a link, a hard link
// or a mount of the same file is the same file. Compared when the test runs, so that a file
// mounted after the start-up, or a link changed since, is known too. False when the
// configuration does not name it.
func pinsOf(m map[string][]Pin, resolved string) ([]Pin, bool) {
	var pins []Pin
	named := false
	for file, those := range m {
		if sameFile(file, resolved) {
			pins, named = append(pins, those...), true
		}
	}
	return pins, named
}

// ownedBy reports whether one of the pins is the endpoint endpointID's.
func ownedBy(pins []Pin, endpointID string) bool {
	if !endpointIDPattern.MatchString(endpointID) {
		return false
	}
	for _, p := range pins {
		if p.ID == endpointID {
			return true
		}
	}
	return false
}

// sameFile reports whether the file of the configuration and the resolved file of a test are
// one: by name, once both are absolute with their links resolved, or by identity (os.SameFile).
func sameFile(configured, resolved string) bool {
	path, err := filepath.Abs(configured)
	if err != nil {
		return false
	}
	if path == resolved {
		return true
	}
	if real, err := filepath.EvalSymlinks(path); err == nil && real == resolved {
		return true
	}
	a, errA := os.Stat(path)
	b, errB := os.Stat(resolved)
	return errA == nil && errB == nil && os.SameFile(a, b)
}

// allows reports whether a test of the endpoint endpointID that connects to dest may use a
// secret pinned to pins.
func allows(pins []Pin, endpointID string, dest Destination) bool {
	if !endpointIDPattern.MatchString(endpointID) {
		return false
	}
	for _, p := range pins {
		if p.ID == endpointID && p.Dest.same(dest) {
			return true
		}
	}
	return false
}

// Configure sets, from the connectors' configuration, the secrets, files and folders a test may
// read: those of the endpoints for a test of their own endpoint only (Pins), and the prefixes
// and folders of connectionTest for the others. The stored secrets (Opener, Endpoints) are set
// apart, with the store.
func (t *Tester) Configure(cfg *service.Config) {
	refused := t.Pins.Files
	t.Pins = PinsFrom(cfg)
	for file, pins := range refused {
		t.Pins.Files[file] = append(t.Pins.Files[file], pins...)
	}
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
