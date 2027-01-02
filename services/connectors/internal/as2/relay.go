package as2

import (
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/server"
)

// What the relay leaves in the folder "relayed" for a delivery: its last word on the connection, which
// the gateway only knows as an HTTP error of ours.
const (
	relayDone        = "done"
	relayForbidden   = "forbidden destination"
	relayUntrusted   = "certificate not trusted"
	relayUnreachable = "not reachable"
	relayUnknown     = "no such endpoint"
	relayAnswered    = "HTTP "
)

// maxAnswer bounds the answer of a partner: a receipt is a few kilobytes.
const maxAnswer = 1 << 20

// Relay carries the requests of the gateway to the partners. The gateway has no way out of its
// network: it signs and encrypts, and this service connects, through the destination guard and with
// the TLS checks of every other endpoint. It goes where the endpoint says, never where a message says:
//
//	POST /<token>/send/<endpoint id>             to the url of the endpoint
//	POST /<token>/receipt/<endpoint id>?to=URL   to URL, when its host is the one of the endpoint's url
//	                                             or receiptUrl
//
// The token is in the configuration of the gateway, which nobody else reads: other containers reach the
// port too.
type Relay struct {
	// Token is what the first part of a path must be; nothing is carried while it is empty.
	Token    func() string
	Endpoint func(id string) (Endpoint, bool)
	Folders  Folders
	Log      *slog.Logger
	// Refused is told of a connection refused for the partner's certificate.
	Refused func(e Endpoint, err error)
	// Client replaces the one that goes through the destination guard, in tests.
	Client *http.Client
}

// timeouts of a request to a partner: it may take minutes to answer with its receipt.
const (
	connectTimeout = 30 * time.Second
	answerTimeout  = 5 * time.Minute
	// A whole exchange: a large message over a slow line, then the answer.
	exchangeTimeout = 20 * time.Minute
)

// NewClient is the client of the relay. It follows no redirect: a partner does not choose where its
// messages go, and a signed message does not go elsewhere.
func NewClient() *http.Client {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = nil
	t.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		return egress.Dial(ctx, network, address, connectTimeout)
	}
	t.TLSHandshakeTimeout = connectTimeout
	t.ResponseHeaderTimeout = answerTimeout
	t.MaxIdleConnsPerHost = 4
	t.IdleConnTimeout = 30 * time.Second
	t.DisableCompression = true
	return &http.Client{
		Transport:     t,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// Headers that belong to one connection, or that a partner has no use for.
var hopHeaders = []string{"Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Proxy-Connection",
	"TE", "Trailer", "Transfer-Encoding", "Upgrade", "Host", "Content-Length", "Accept-Encoding"}

// Our Message-ID, of which the delivery is the first part (as2_message_id_format of the gateway).
var ownMessageID = regexp.MustCompile(`^<?([0-9a-f]{32})@`)

// ServeHTTP implements http.Handler.
func (r *Relay) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	token, path, _ := strings.Cut(strings.TrimPrefix(q.URL.Path, "/"), "/")
	kind, id, _ := strings.Cut(path, "/")
	if want := r.Token(); want == "" || subtle.ConstantTimeCompare([]byte(token), []byte(want)) != 1 ||
		q.Method != http.MethodPost || (kind != "send" && kind != "receipt") {
		http.NotFound(w, q)
		return
	}
	e, known := r.Endpoint(id)
	if !known || !e.Active || e.settingsErr != nil || e.Settings.Validate() != nil {
		if m := ownMessageID.FindStringSubmatch(q.Header.Get("Message-Id")); m != nil && kind == "send" {
			r.say(m[1], relayUnknown) // nothing was sent: not for the partner to be asked about
		}
		http.Error(w, "no such endpoint", http.StatusNotFound)
		return
	}
	target, delivery := e.Settings.URL, ""
	if kind == "receipt" {
		var ours bool
		if target, ours = receiptAddress(e.Settings, q.URL.Query().Get("to")); !ours {
			r.Log.Warn("a receipt asked for at another host than the partner's is not sent: set the endpoint's receiptUrl if it is right",
				"endpoint", e.Name, "environment", e.Environment)
			http.Error(w, "not an address of the partner", http.StatusForbidden)
			return
		}
	} else if m := ownMessageID.FindStringSubmatch(q.Header.Get("Message-Id")); m != nil {
		delivery = m[1]
	}
	status, err := r.forward(w, q, target)
	word := relayDone
	switch {
	case err != nil:
		word = relayWord(err)
		if word == relayUntrusted && r.Refused != nil {
			r.Refused(e, err)
		}
		r.Log.Warn("a partner's AS2 server could not be reached", "endpoint", e.Name, "environment", e.Environment, "reason", word)
	case status < 200 || status > 299:
		word = fmt.Sprintf("%s%d", relayAnswered, status)
		r.Log.Warn("a partner's AS2 server answered with an error", "endpoint", e.Name, "environment", e.Environment, "status", status)
	}
	if delivery != "" {
		r.say(delivery, word)
	}
	if err != nil {
		http.Error(w, word, http.StatusBadGateway)
	}
}

// receiptAddress is where a receipt asked for at an address goes: to the host of the endpoint, its url's or
// its receiptUrl's, as the endpoint writes it. What a message says gives the path only.
func receiptAddress(s Settings, asked string) (target string, ours bool) {
	if !address.MatchString(asked) {
		return "", false
	}
	to, err := url.Parse(asked)
	if err != nil {
		return "", false
	}
	for _, known := range []string{s.URL, s.ReceiptURL} {
		if of, err := url.Parse(known); err == nil && known != "" && sameHost(asked, known) {
			at := url.URL{Scheme: of.Scheme, Host: of.Host, Path: to.Path, RawPath: to.RawPath, RawQuery: to.RawQuery}
			return at.String(), true
		}
	}
	return "", false
}

// say leaves the last word on the connection of a delivery.
func (r *Relay) say(delivery, word string) {
	if err := publish(r.Folders.relayed(), delivery, bytes.NewReader([]byte(word))); err != nil {
		r.Log.Warn("could not note what became of a request", "error", err.Error())
	}
}

// forward sends the request on and copies the answer back. An error means that nothing was
// answered yet.
func (r *Relay) forward(w http.ResponseWriter, q *http.Request, target string) (int, error) {
	ctx, cancel := context.WithTimeout(q.Context(), exchangeTimeout)
	defer cancel()
	out, err := http.NewRequestWithContext(ctx, http.MethodPost, target, q.Body)
	if err != nil {
		return 0, errors.New("the address is not a URL")
	}
	out.Header = q.Header.Clone()
	for _, name := range hopHeaders {
		out.Header.Del(name)
	}
	out.ContentLength = q.ContentLength
	answer, err := r.Client.Do(out)
	if err != nil {
		return 0, err
	}
	defer func() { _ = answer.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(answer.Body, maxAnswer+1))
	if err != nil {
		return 0, err
	}
	if len(body) > maxAnswer {
		return 0, errors.New("the answer is too large for a receipt")
	}
	for name, values := range answer.Header {
		w.Header()[name] = values
	}
	for _, name := range hopHeaders {
		w.Header().Del(name)
	}
	w.Header().Del("Location") // the gateway goes nowhere a partner says
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	w.WriteHeader(answer.StatusCode)
	_, _ = w.Write(body)
	return answer.StatusCode, nil
}

// relayWord names what went wrong, without the partner's address nor its words.
func relayWord(err error) string {
	var verify *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	switch {
	case errors.Is(err, egress.ErrForbidden):
		return relayForbidden
	case errors.As(err, &verify), errors.As(err, &authority), errors.As(err, &hostname), errors.As(err, &invalid):
		return relayUntrusted
	}
	return relayUnreachable
}

// Serve runs the relay until ctx is done, then lets the requests under way finish for grace.
func (r *Relay) Serve(ctx context.Context, listener net.Listener, grace time.Duration) error {
	srv := &http.Server{Handler: server.Guarded(r, r.Log), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 1 << 16,
		// The gateway sends a message whole, then waits as long as the partner.
		ReadTimeout: exchangeTimeout, WriteTimeout: exchangeTimeout + time.Minute}
	served := make(chan error, 1)
	go func() { served <- srv.Serve(listener) }()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	stop, cancel := context.WithTimeout(context.WithoutCancel(ctx), grace)
	defer cancel()
	if err := srv.Shutdown(stop); err != nil {
		_ = srv.Close()
	}
	return nil
}
