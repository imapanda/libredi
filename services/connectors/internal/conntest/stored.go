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

// Destination is where an endpoint connects: the only place a stored secret may be sent.
type Destination struct {
	Kind string // sftp, ftp, imap or webhook
	// Scheme is the URL scheme of a webhook.
	Scheme string
	Host   string
	Port   int
}

// same reports whether two destinations are the same place.
func (d Destination) same(o Destination) bool {
	return d.Kind == o.Kind && d.Scheme == o.Scheme && d.Port == o.Port &&
		strings.EqualFold(strings.TrimSuffix(d.Host, "."), strings.TrimSuffix(o.Host, "."))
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
		if e.ID == "" {
			continue
		}
		switch {
		case e.SFTP != nil:
			out[e.ID] = Destination{Kind: service.KindSFTP, Host: e.SFTP.Host, Port: sftpPort(e.SFTP.Port)}
		case e.FTP != nil:
			out[e.ID] = Destination{Kind: service.KindFTP, Host: e.FTP.Host, Port: ftpPort(e.FTP.Port, e.FTP.TLS)}
		case e.IMAP != nil:
			out[e.ID] = Destination{Kind: service.KindIMAP, Host: e.IMAP.Host, Port: imapPort(e.IMAP.Port, e.IMAP.TLS)}
		case e.SMTP != nil:
			out[e.ID] = Destination{Kind: service.KindSMTP, Host: e.SMTP.Host, Port: e.SMTP.Port}
		case e.Webhook != nil:
			if d, ok := webhookDestination(e.Webhook.URL); ok {
				out[e.ID] = d
			}
		}
	}
	return out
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
