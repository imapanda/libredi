package email

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-sasl"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// OAuth2 is how to log in to a mail server that takes a token instead of a password: Microsoft 365 takes
// no password over IMAP. The token is asked for in the service's own name, without a person (the client
// credentials grant, RFC 6749, section 4.4), and given to the mail server with XOAUTH2.
type OAuth2 struct {
	TokenURL     string     `json:"tokenUrl"`
	ClientID     string     `json:"clientId"`
	ClientSecret secret.Ref `json:"clientSecret"`
	Scope        string     `json:"scope,omitempty"`
}

func (o OAuth2) validate() error {
	var errs []error
	if u, err := url.Parse(o.TokenURL); err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Fragment != "" {
		errs = append(errs, errors.New("oauth2: tokenUrl must be an https address"))
	}
	if o.ClientID == "" {
		errs = append(errs, errors.New("oauth2: clientId is required"))
	}
	if err := o.ClientSecret.Validate(); err != nil {
		errs = append(errs, fmt.Errorf("oauth2: clientSecret: %w", err))
	}
	return errors.Join(errs...)
}

const (
	// tokenTimeout bounds one request for a token, and maxTokenAnswer what the server may say: tokens
	// are a few kilobytes.
	tokenTimeout   = 30 * time.Second
	maxTokenAnswer = 64 << 10
	// A token is asked for again tokenMargin before its end, so that it does not end on the way.
	tokenMargin = 5 * time.Minute
)

// tokens gives the token of an endpoint, and keeps it while it is good. Safe for concurrent use: the
// deliveries of an endpoint share one.
type tokens struct {
	config OAuth2
	secret string
	client *http.Client
	now    func() time.Time

	mu    sync.Mutex // held during a request, for which the others wait
	token string
	until time.Time
}

// newTokens reads the client's secret once. The requests go through the egress policy, as every
// connection of an endpoint.
func newTokens(o OAuth2, getenv func(string) string) (*tokens, error) {
	value, err := o.ClientSecret.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return egress.Dial(ctx, network, addr, tokenTimeout)
	}
	return &tokens{config: o, secret: string(value), now: time.Now, client: &http.Client{
		Transport: transport, Timeout: tokenTimeout,
		// The secret is in the request: it goes nowhere else.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// tokenRefused is the token server's refusal of the client, its secret or what it asks for: a person
// has to change something. What is not one may pass: a server that does not answer, or is busy.
type tokenRefused struct{ code string }

func (t tokenRefused) Error() string { return "the token server refused the client: " + t.code }

// errorCode is an error of RFC 6749, section 5.2. The description beside it is the server's own text,
// with ids of the account in it: it is not kept.
var errorCode = regexp.MustCompile(`^[a-z_]{1,64}$`)

// get returns a token, and whether it was just made.
func (t *tokens) get(ctx context.Context) (token string, fresh bool, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.token != "" && t.now().Before(t.until) {
		return t.token, false, nil
	}
	asked := t.now()
	token, life, err := t.ask(ctx)
	if err != nil {
		return "", false, fmt.Errorf("oauth2: %w", err)
	}
	t.token, t.until = token, asked.Add(life-min(tokenMargin, life/2))
	return token, true, nil
}

// forget drops a token that the mail server refused, unless another was made since.
func (t *tokens) forget(token string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.token == token {
		t.token = ""
	}
}

func (t *tokens) ask(ctx context.Context) (token string, life time.Duration, err error) {
	form := url.Values{"grant_type": {"client_credentials"}, "client_id": {t.config.ClientID}, "client_secret": {t.secret}}
	if t.config.Scope != "" {
		form.Set("scope", t.config.Scope)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.config.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", 0, errors.New("the token request could not be made")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := t.client.Do(req)
	if err != nil {
		// Without the address, which the error of the client quotes.
		var of *url.Error
		if errors.As(err, &of) {
			err = of.Err
		}
		return "", 0, fmt.Errorf("the token server: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTokenAnswer+1))
	if err != nil {
		return "", 0, fmt.Errorf("the token server: %w", err)
	}
	var answer struct {
		AccessToken string      `json:"access_token"`
		TokenType   string      `json:"token_type"`
		ExpiresIn   json.Number `json:"expires_in"`
		Error       string      `json:"error"`
	}
	parsed := len(body) <= maxTokenAnswer && json.Unmarshal(body, &answer) == nil
	switch {
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		if !parsed || !errorCode.MatchString(answer.Error) {
			answer.Error = fmt.Sprintf("status %d", resp.StatusCode)
		}
		if answer.Error == "temporarily_unavailable" {
			return "", 0, errors.New("the token server is busy")
		}
		return "", 0, tokenRefused{answer.Error}
	case resp.StatusCode != http.StatusOK:
		return "", 0, fmt.Errorf("the token server answered %d", resp.StatusCode)
	case !parsed || answer.AccessToken == "" || !strings.EqualFold(answer.TokenType, "bearer") ||
		// A control character would end the token in the login (xoauth2).
		strings.ContainsFunc(answer.AccessToken, func(r rune) bool { return r <= ' ' || r >= 0x7f }):
		return "", 0, errors.New("the token server gave no token that can be used")
	}
	seconds, err := answer.ExpiresIn.Int64()
	if err != nil || seconds <= 0 || seconds > 86400 {
		seconds = 600 // not said, or not credible: a while, and another is asked for
	}
	return answer.AccessToken, time.Duration(seconds) * time.Second, nil
}

// xoauth2 is the client of the XOAUTH2 mechanism, which Microsoft and Google document: the user and the
// token in one message. A server that refuses says why in a challenge, and waits for an empty answer
// before it ends the login.
type xoauth2 struct{ user, token string }

// Start implements sasl.Client.
func (x xoauth2) Start() (mechanism string, response []byte, err error) {
	return mechanismXOAUTH2, []byte("user=" + x.user + "\x01auth=Bearer " + x.token + "\x01\x01"), nil
}

// Next implements sasl.Client.
func (x xoauth2) Next([]byte) ([]byte, error) { return []byte{}, nil }

const mechanismXOAUTH2 = "XOAUTH2"

var _ sasl.Client = xoauth2{}
