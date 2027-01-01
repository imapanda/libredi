// Package intake is the one client the connectors have of the api's intake by reference,
// POST /messages/archived: the file is already in the shared archive, so only its reference
// and size travel, and the api checks that the object exists with this size (ADR 10,
// section 4). The pollers of the service and the SFTP gateway hook both record files through
// it, so the request, its headers and the classification of the answers are written once.
//
// The request and the body are the generated ones (internal/generated/api, from
// contracts/openapi/api.yaml); the answer is read here, because the caller must tell a
// refusal that will not change (4xx) from one that may (5xx, 408, 429), and the generated
// parser would hide the status behind a decoding error.
package intake

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// maxAnswer bounds what is read of an answer: a message is a few hundred bytes.
const maxAnswer = 1 << 20

// Options configures a Client.
type Options struct {
	URL         string           // the api, for example "http://api:8080"
	Token       string           // API token of an operator, sent as a bearer token
	Environment string           // environment of the messages, unless a File names its own
	HTTPClient  *http.Client     // nil means a client with a 60 s timeout
	Now         func() time.Time // nil means time.Now
}

// File is a file already in the archive, as the intake records it.
type File struct {
	Ref            archive.Ref
	Size           int64
	IdempotencyKey string // the same for every attempt to record this file
	EndpointID     string // the endpoint it came through
	RemoteName     string // its name where the connector found it
	PartnerID      string // when the connector knows it; empty means not sent
	// Environment is the environment of the endpoint (#437); the client's when empty.
	Environment string
}

// ErrNoMessageID means the api answered 200 or 201 without a message in its body. Recording
// again is safe (the idempotency key), so it is not permanent.
var ErrNoMessageID = errors.New("intake: answer without a message id")

// StatusError is an answer of the api that is not a recorded message. RetryAfter is the wait
// its Retry-After header asked for (429: a partner's quota, #480), zero when it gave none.
type StatusError struct {
	StatusCode int
	RetryAfter time.Duration
}

func (e *StatusError) Error() string { return fmt.Sprintf("intake answered %d", e.StatusCode) }

// Permanent reports whether sending the same request again cannot help: a client error
// other than 408 and 429. The usual one is 422, the object is missing or of another size.
func (e *StatusError) Permanent() bool {
	c := e.StatusCode
	return c >= 400 && c < 500 && c != http.StatusRequestTimeout && c != http.StatusTooManyRequests
}

// Client records files through the intake. It is safe for concurrent use.
type Client struct {
	api         *api.Client
	environment string
	now         func() time.Time
	// Answered, when set, is told of the status of each answer of the api, whatever it says, and
	// of the environment of the file it is about. Set it before the client is used.
	Answered func(environment string, status int)
}

// New returns a Client. It fails when the URL is not one.
func New(o Options) (*Client, error) {
	if _, err := url.Parse(o.URL); err != nil {
		return nil, fmt.Errorf("intake: %w", err)
	}
	hc := o.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 60 * time.Second}
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	header := "Bearer " + o.Token
	generated, err := api.NewClient(o.URL,
		api.WithHTTPClient(boundedAnswers{hc}),
		api.WithRequestEditorFn(func(ctx context.Context, req *http.Request) error {
			req.Header.Set("Authorization", header)
			if trace, ok := obs.TraceFrom(ctx); ok {
				req.Header.Set("traceparent", trace.Traceparent())
			}
			return nil
		}))
	if err != nil {
		return nil, fmt.Errorf("intake: %w", err)
	}
	return &Client{api: generated, environment: o.Environment, now: now}, nil
}

// Record asks the api to record f as a message and returns the id of the message. Recording
// a file again with the same idempotency key returns the same message. An error is a
// *StatusError (the api refused: see Permanent), ErrNoMessageID, or a transport error, which
// is worth retrying.
func (c *Client) Record(ctx context.Context, f File) (string, error) {
	environment := f.Environment
	if environment == "" {
		environment = c.environment
	}
	file := api.ArchivedFile{
		Environment: environment, ArchiveSha256: string(f.Ref), Size: int(f.Size),
		ReceivedAt: c.now().UTC(), IdempotencyKey: f.IdempotencyKey,
		EndpointId: &f.EndpointID, RemoteName: &f.RemoteName,
	}
	if f.PartnerID != "" {
		file.PartnerId = &f.PartnerID
	}
	resp, err := c.api.ReceiveArchivedMessage(ctx, file)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if c.Answered != nil {
		c.Answered(environment, resp.StatusCode)
	}
	answer, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return "", &StatusError{StatusCode: resp.StatusCode, RetryAfter: retryAfter(resp.Header.Get("Retry-After"), c.now())}
	}
	var m api.Message
	if json.Unmarshal(answer, &m) != nil || m.Id == "" {
		return "", ErrNoMessageID
	}
	return m.Id, nil
}

// boundedAnswers sends requests with its client and lets no more than maxAnswer bytes of an
// answer be read: the generated client reads the whole body.
type boundedAnswers struct{ client *http.Client }

func (b boundedAnswers) Do(req *http.Request) (*http.Response, error) {
	resp, err := b.client.Do(req)
	if err != nil {
		return nil, err
	}
	resp.Body = struct {
		io.Reader
		io.Closer
	}{io.LimitReader(resp.Body, maxAnswer), resp.Body}
	return resp, nil
}

// maxRetryAfter bounds a wait the api asks for: a day, as its daily quotas end at midnight.
const maxRetryAfter = 24 * time.Hour

// retryAfter reads a Retry-After header: seconds, or an HTTP date. Zero when absent or not one.
func retryAfter(v string, now time.Time) time.Duration {
	if v == "" {
		return 0
	}
	s, err := strconv.ParseInt(v, 10, 64)
	switch {
	case err == nil && s <= 0:
		return 0
	case err == nil:
		return min(time.Duration(min(s, int64(maxRetryAfter/time.Second)))*time.Second, maxRetryAfter)
	case errors.Is(err, strconv.ErrRange):
		if strings.HasPrefix(v, "-") {
			return 0
		}
		return maxRetryAfter // more seconds than an int64 holds: the longest wait
	}
	if at, err := http.ParseTime(v); err == nil && at.After(now) {
		return min(at.Sub(now), maxRetryAfter)
	}
	return 0
}
