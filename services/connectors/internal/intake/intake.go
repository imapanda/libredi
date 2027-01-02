// Package intake is the one client the connectors have of the api's intake by reference,
// POST /messages/archived: the file is already in the shared archive, so only its reference
// and size travel, and the api checks that the object exists with this size (ADR 10,
// section 4). The pollers of the service and the SFTP gateway hook both record files through
// it, so the request, its headers and the classification of the answers are written once.
//
// The request and the body are the generated ones (internal/generated/api, from
// contracts/openapi/api.yaml); the answer is read here, because the caller must tell a
// refusal of the file (413) from any other, and the generated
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
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/circuit"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// maxAnswer bounds what is read of an answer: a message is a few hundred bytes.
const maxAnswer = 1 << 20

// Options configures a Client.
type Options struct {
	URL         string       // the api, for example "http://api:8080"
	Token       string       // API token of an operator, sent as a bearer token
	Environment string       // environment of the messages, unless a File names its own
	HTTPClient  *http.Client // nil means a client of its own
	// Timeout is how long a call may take, all the times it is made together; DefaultTimeout when zero.
	Timeout time.Duration
	// Retry is how often a call is made in all, and the waits between; DefaultRetry when zero.
	Retry retry.Policy
	// Circuit leaves the api alone while it keeps failing; nil means one of its own.
	Circuit *circuit.Circuit
	// Answered, when set, is told of each answer of the api to Record: a nil error, or the error.
	Answered func(f File, err error)
	Now      func() time.Time // nil means time.Now
	// Sleep waits between two times; nil means for real. For the tests.
	Sleep func(ctx context.Context, d time.Duration) error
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
	// Problem is the stable code of the problem document, for programs ("" when it has none).
	Problem string
}

func (e *StatusError) Error() string {
	if e.Problem == "" {
		return fmt.Sprintf("intake answered %d", e.StatusCode)
	}
	return fmt.Sprintf("intake answered %d (%s)", e.StatusCode, e.Problem)
}

// RefusesTheFile reports whether the api refuses the file itself, so that sending it again cannot
// help: 413, over what its partner may send.
func (e *StatusError) RefusesTheFile() bool { return e.StatusCode == http.StatusRequestEntityTooLarge }

// TurnedOff reports whether an administrator turned off the endpoint or the partner of the file in
// the api: the file waits at its source until it is turned on again, as the administrator wants.
func (e *StatusError) TurnedOff() bool {
	return e.Problem == "ENDPOINT_DISABLED" || e.Problem == "PARTNER_INACTIVE"
}

// RefusesTheCaller reports whether the api refuses what the connectors or the configuration say
// rather than the file: their token expired or revoked, its role or its environments (401, 403),
// an endpoint or a partner the api does not have, an archive that is not the api's (422), a route
// or a field one of the two versions does not know (404, 400). Every file gets the same answer
// until a person fixes it (#648). What an administrator turned off needs no fixing.
func (e *StatusError) RefusesTheCaller() bool {
	c := e.StatusCode
	return !e.TurnedOff() && c >= 400 && c < 500 && !e.RefusesTheFile() && c != http.StatusRequestTimeout && c != http.StatusTooManyRequests
}

// Code is the errorCode of the logs (obs.Coder).
func (e *StatusError) Code() string {
	switch {
	case e.TurnedOff():
		return "INTAKE_TURNED_OFF"
	case e.StatusCode == http.StatusUnauthorized, e.StatusCode == http.StatusForbidden:
		return "INTAKE_TOKEN_REFUSED"
	case e.RefusesTheCaller():
		return "INTAKE_REFUSED"
	case e.RefusesTheFile():
		return "FILE_REFUSED"
	}
	return ""
}

// A file the api's contract has no place for (ArchivedFile): refused before it is sent, since the
// api's 400 would not say that it is the file's.
var (
	ErrEmptyFile = errors.New("intake: the file is empty")
	ErrFileName  = errors.New("intake: the name of the file is longer than 1024 characters")
)

// maxRemoteName is the longest name of a file in the contract.
const maxRemoteName = 1024

// Classify says what an error of Record or Find means for a source of files:
//   - permanent (retry.Permanent): the file itself is refused, and is to be set aside;
//   - later (retry.After): it is not the file's failure, and the next file would get the same. The
//     source stops there and keeps the file, until the time the api gave (429, a partner's quota,
//     #480: a minute when it gave none), or its next poll. So it does while the api is left alone
//     (circuit.OpenError).
func Classify(err error) error {
	var status *StatusError
	var open *circuit.OpenError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &open):
		return retry.After(err, open.After)
	case errors.Is(err, ErrEmptyFile), errors.Is(err, ErrFileName):
		return retry.Permanent(err)
	case !errors.As(err, &status):
		return retry.Later(err) // a timeout, the network
	case status.RefusesTheFile():
		return retry.Permanent(err)
	case status.StatusCode == http.StatusTooManyRequests && status.RetryAfter == 0:
		return retry.After(err, time.Minute)
	}
	return retry.After(err, status.RetryAfter)
}

// Client records files through the intake. It is safe for concurrent use.
type Client struct {
	api         *api.Client
	environment string
	now         func() time.Time
	answered    func(f File, err error)
}

// New returns a Client. It fails when the URL is not one.
func New(o Options) (*Client, error) {
	if _, err := url.Parse(o.URL); err != nil {
		return nil, fmt.Errorf("intake: %w", err)
	}
	hc := o.HTTPClient
	if hc == nil {
		hc = &http.Client{}
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	made := &calls{client: hc, timeout: o.Timeout, policy: o.Retry, circuit: o.Circuit, now: now, sleep: o.Sleep}
	if made.timeout <= 0 {
		made.timeout = DefaultTimeout
	}
	if made.policy == (retry.Policy{}) {
		made.policy = DefaultRetry
	}
	if err := made.policy.Validate(); err != nil {
		return nil, fmt.Errorf("intake: %w", err)
	}
	if made.circuit == nil {
		made.circuit = circuit.New(circuit.Options{Dependency: "api"})
	}
	if made.sleep == nil {
		made.sleep = pause
	}
	header := "Bearer " + o.Token
	generated, err := api.NewClient(o.URL,
		api.WithHTTPClient(made),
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
	answered := o.Answered
	if answered == nil {
		answered = func(File, error) {}
	}
	return &Client{api: generated, environment: o.Environment, now: now, answered: answered}, nil
}

// Recorded is the message a file has.
type Recorded struct {
	MessageID string
	// Earlier is true when the idempotency key had its message before this call: nothing new was
	// recorded. A call made again may have recorded it itself the first time, its answer lost: that
	// is taken as new.
	Earlier bool
}

// Record asks the api to record f as a message and returns the message. Recording
// a file again with the same idempotency key returns the same message. An error is a
// *StatusError (the api refused), ErrEmptyFile, ErrFileName, ErrNoMessageID, a transport error, or
// a *circuit.OpenError (the api keeps failing and was not asked): see Classify. What can pass in a
// moment was tried again already (calls.go).
func (c *Client) Record(ctx context.Context, f File) (Recorded, error) {
	if f.Environment == "" {
		f.Environment = c.environment
	}
	recorded, err := c.record(ctx, f)
	c.answered(f, err)
	return recorded, err
}

func (c *Client) record(ctx context.Context, f File) (Recorded, error) {
	f.RemoteName = storedName(f.RemoteName)
	switch {
	case f.Size == 0:
		return Recorded{}, ErrEmptyFile
	case utf16Length(f.RemoteName) > maxRemoteName:
		return Recorded{}, ErrFileName
	}
	file := api.ArchivedFile{
		Environment: f.Environment, ArchiveSha256: string(f.Ref), Size: int(f.Size),
		ReceivedAt: c.now().UTC(), IdempotencyKey: f.IdempotencyKey,
		EndpointId: &f.EndpointID,
	}
	if f.RemoteName != "" { // a part of a mail may have none, and the api refuses an empty one
		file.RemoteName = &f.RemoteName
	}
	if f.PartnerID != "" {
		file.PartnerId = &f.PartnerID
	}
	doubt := false // an earlier time of this very call may have recorded it
	resp, err := c.api.ReceiveArchivedMessage(context.WithValue(ctx, doubtKey{}, &doubt), file)
	if err != nil {
		return Recorded{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	answer, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return Recorded{}, c.refused(resp, answer)
	}
	var m api.Message
	if json.Unmarshal(answer, &m) != nil || m.Id == "" {
		return Recorded{}, ErrNoMessageID
	}
	return Recorded{MessageID: m.Id, Earlier: resp.StatusCode == http.StatusOK && !doubt}, nil
}

// refused is the error of an answer that is not the one asked for.
func (c *Client) refused(resp *http.Response, answer []byte) *StatusError {
	code, _ := problemOf(resp.StatusCode, answer)
	return &StatusError{StatusCode: resp.StatusCode, Problem: code,
		RetryAfter: retry.AfterHeader(resp.Header.Get("Retry-After"), c.now())}
}

// FileName makes a name that the contract takes of one that a sender chose, which may be a path, hold
// control characters, or be missing: fallback then.
func FileName(name, fallback string) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == utf8.RuneError {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(path.Base(strings.ReplaceAll(name, `\`, "/")))
	for utf16Length(name) > maxRemoteName {
		_, size := utf8.DecodeRuneInString(name) // the end stays, with the extension
		name = name[size:]
	}
	if strings.Trim(name, "./ ") == "" {
		return fallback
	}
	return name
}

// storedName is a name as the api keeps it. An old FTP server sends bytes that are not UTF-8, which
// JSON does not take, and PostgreSQL keeps no zero byte: the api would answer 500 for that file for
// ever, as if it were down.
func storedName(name string) string {
	return strings.ReplaceAll(string([]rune(name)), "\x00", "\ufffd")
}

// utf16Length is the length of a text as the api counts it, in UTF-16 units.
func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		n += max(utf16.RuneLen(r), 1)
	}
	return n
}

// findLimit is how many messages Find looks through, the newest first: the largest page of the
// api. They all have the name of the file in theirs, and came since it was written.
const findLimit = 100

// Find returns the id of the newest message the api received for the same file, by its remote
// name and its content, at or after since, but those that not names; "" when there is none. A message
// made by a replay is not the file received. Its errors are those of Record.
//
// It is GET /messages, written by hand: the generated client has no operation with query
// parameters (tools/codegen/oapi-codegen.yaml).
func (c *Client) Find(ctx context.Context, f File, since time.Time, not func(id string) bool) (string, error) {
	f.RemoteName = storedName(f.RemoteName)
	environment := f.Environment
	if environment == "" {
		environment = c.environment
	}
	server, err := url.Parse(c.api.Server)
	if err != nil {
		return "", fmt.Errorf("intake: %w", err)
	}
	u := server.JoinPath("messages")
	u.RawQuery = url.Values{"environment": {environment}, "q": {searchable(f.RemoteName)},
		"receivedFrom": {since.UTC().Format(time.RFC3339Nano)}, "limit": {strconv.Itoa(findLimit)}}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", fmt.Errorf("intake: %w", err)
	}
	for _, edit := range c.api.RequestEditors {
		if err := edit(ctx, req); err != nil {
			return "", err
		}
	}
	resp, err := c.api.Client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	answer, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return "", c.refused(resp, answer)
	}
	var page api.MessageList
	if err := json.Unmarshal(answer, &page); err != nil {
		return "", fmt.Errorf("intake: the list of messages: %w", err)
	}
	for _, m := range page.Items {
		if m.FileName != nil && *m.FileName == f.RemoteName && m.FileSha256 == string(f.Ref) &&
			m.ReplayOf == nil && !m.ReceivedAt.Before(since) && !not(m.Id) {
			return m.Id, nil
		}
	}
	return "", nil
}

// searchable is a name as the api's text filter takes it, 200 characters at most (two for one
// beyond the basic plane): the end of a longer one, which is the file's own name.
func searchable(name string) string {
	runes := []rune(name)
	if len(runes) <= 100 {
		return name
	}
	return string(runes[len(runes)-100:])
}
