package webhook

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/commit"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Config describes an outbound webhook.
type Config struct {
	URL       string          `json:"url"`
	Secret    secret.Ref      `json:"secret"`
	AllowHTTP bool            `json:"allowHttp,omitempty"` // plain http, for a receiver on a private network
	Timeout   config.Duration `json:"timeout,omitempty"`   // per attempt, 30 s when zero
}

// Validate checks the configuration without reading the secret.
func (c Config) Validate() error {
	u, err := url.Parse(c.URL)
	switch {
	case err != nil:
		// Not the parser's error: it quotes the URL, which may hold a secret.
		return errors.New("webhook: url is not a URL")
	case u.Host == "" || (u.Scheme != "https" && !(u.Scheme == "http" && c.AllowHTTP)):
		return fmt.Errorf("webhook: url must be an absolute https URL (http needs allowHttp), got %q", redacted(c.URL))
	case u.User != nil:
		return errors.New("webhook: url must not hold credentials")
	}
	return c.Secret.Validate()
}

// Sender posts signed webhooks to one URL.
type Sender struct {
	url    string
	secret []byte
	client *http.Client
	Retry  retry.Policy // zero value means retry.Default
	Now    func() time.Time
}

// NewSender validates the configuration and reads its secret once. client may be nil;
// redirects are never followed, as they would send the signed body elsewhere.
func NewSender(c Config, getenv func(string) string, client *http.Client) (*Sender, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	key, err := c.Secret.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	timeout := time.Duration(c.Timeout)
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	var transport http.RoundTripper
	if client != nil {
		transport = client.Transport
	} else {
		// Connections go through the egress policy: a webhook URL cannot reach the
		// internal network or the cloud metadata service.
		t := http.DefaultTransport.(*http.Transport).Clone()
		t.Proxy = nil
		t.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return egress.Dial(ctx, network, addr, timeout)
		}
		transport = t
	}
	return &Sender{url: c.URL, secret: key, client: &http.Client{
		Transport:     transport,
		Timeout:       timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Result describes a delivered webhook.
type Result struct {
	Status   int
	Attempts int
}

// StatusError is a non-2xx answer.
type StatusError struct{ Status int }

func (e StatusError) Error() string { return fmt.Sprintf("webhook: status %d", e.Status) }

// Send posts body with a fresh timestamp and signature on every attempt and the same
// idempotency key. Network errors, 408, 429 and 5xx are retried; other statuses are not.
func (s *Sender) Send(ctx context.Context, idempotencyKey, contentType string, body []byte) (Result, error) {
	return s.SendFrom(ctx, idempotencyKey, contentType, func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(body)), nil
	})
}

// SendFrom is Send for a body read from open, never held whole: it is read once to sign it,
// then once more for each attempt, as it goes out. open must give the same bytes each time (an
// archived file does).
func (s *Sender) SendFrom(ctx context.Context, idempotencyKey, contentType string, open func() (io.ReadCloser, error)) (Result, error) {
	if idempotencyKey == "" {
		return Result{}, errors.New("webhook: an idempotency key is required")
	}
	policy := s.Retry
	if policy == (retry.Policy{}) {
		policy = retry.Default
	}
	now := s.Now
	if now == nil {
		now = time.Now
	}
	var res Result
	attempts, err := retry.Do(ctx, policy, func(ctx context.Context, _ int) error {
		ts := now().Unix()
		signature, size, err := signFrom(s.secret, ts, open)
		if err != nil {
			return err
		}
		var body io.ReadCloser = http.NoBody // an empty file: no body to probe
		if size > 0 {
			if body, err = open(); err != nil {
				return err
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url, body)
		if err != nil {
			_ = body.Close()
			return retry.Permanent(withoutURL(err))
		}
		req.ContentLength = size
		req.Header.Set("Content-Type", contentType)
		req.Header.Set(HeaderTimestamp, fmt.Sprint(ts))
		req.Header.Set(HeaderSignature, signature)
		req.Header.Set(HeaderIdempotency, idempotencyKey)
		// From here the receiver may have the file, whatever we learn of it.
		end, err := commit.Begin(ctx)
		if err != nil {
			_ = body.Close()
			return err
		}
		defer end()
		resp, err := s.client.Do(req)
		if err != nil {
			return withoutURL(err)
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
		res.Status = resp.StatusCode
		switch {
		case resp.StatusCode >= 200 && resp.StatusCode < 300:
			return nil
		case resp.StatusCode == http.StatusRequestTimeout, resp.StatusCode == http.StatusTooManyRequests, resp.StatusCode >= 500:
			return StatusError{resp.StatusCode}
		default:
			return retry.Permanent(StatusError{resp.StatusCode})
		}
	})
	res.Attempts = attempts
	if err != nil {
		return res, fmt.Errorf("webhook %s: %w", redacted(s.url), err)
	}
	return res, nil
}

// signFrom is Sign over the body open gives, read as it comes; it returns the body's size too.
func signFrom(secret []byte, ts int64, open func() (io.ReadCloser, error)) (string, int64, error) {
	body, err := open()
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = body.Close() }()
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(strconv.FormatInt(ts, 10)))
	mac.Write([]byte("."))
	size, err := io.Copy(mac, body)
	if err != nil {
		return "", 0, err
	}
	return "sha256=" + hex.EncodeToString(mac.Sum(nil)), size, nil
}

// withoutURL is err without the URL that net/http's errors quote whole (#469): its cause, which
// keeps its class (a destination the egress policy forbids, a permanent failure).
func withoutURL(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return urlErr.Err
	}
	return err
}

// redacted is a webhook URL as errors and logs show it (#469): its scheme and host only. The
// query, the user information and often the path of a webhook hold a secret; the endpoint's name
// says which one it is.
func redacted(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "(a URL)"
	}
	return u.Scheme + "://" + u.Host
}
