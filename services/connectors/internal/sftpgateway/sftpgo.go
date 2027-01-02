package sftpgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// API is the part of SFTPGo's REST API the sweeper uses: the user APIs (/api/v2/user/...),
// through an API key of the user scope. Its methods take the SFTPGo user the files are of, and
// their paths as that user sees them.
type API struct {
	URL string // the REST API of SFTPGo on the private network, such as http://sftp-gateway:8080
	Key []byte
	// Account is the SFTPGo user every call acts as: one of the connectors' own, whose home folder
	// holds the home folder of each user under the user's name (docs/sftp-gateway.md, "The sweeper's
	// account"). Without it, a call acts as the user the files are of, if the key is bound to no user
	// and the user's "allow_api_key_auth" is on. What limits the partner then limits the sweeper too:
	// its addresses, its sessions, its permissions, the logins it is denied (#660).
	Account string
	Client  *http.Client // NewClient when nil

	outboxes outboxes // what the deliveries share
}

// as gives the SFTPGo user a call about a file of user acts as, and the path of the file for it.
func (a *API) as(user, file string) (string, string, error) {
	if user == "" || strings.ContainsAny(user, "\x00\r\n") ||
		a.Account != "" && (user == "." || user == ".." || strings.ContainsAny(user, "/\\")) {
		return "", "", errors.New("invalid user name")
	}
	if a.Account == "" {
		return user, file, nil
	}
	return a.Account, "/" + user + file, nil
}

// Entry is a file or folder of a listing (SFTPGo's DirEntry).
type Entry struct {
	Name         string    `json:"name"`
	Size         int64     `json:"size"`
	Mode         uint32    `json:"mode"`
	LastModified time.Time `json:"last_modified"`
}

// Regular reports whether the entry is a plain file: not a folder, a link or a device
// (the type bits of Go's fs.FileMode, which SFTPGo sends).
func (e Entry) Regular() bool { return e.Mode&0x8F280000 == 0 }

// Dir reports whether the entry is a folder.
func (e Entry) Dir() bool { return e.Mode&0x80000000 != 0 }

// StatusError is an answer of SFTPGo other than 2xx. Its text holds the status and what was
// refused only: the body could quote a path.
type StatusError struct {
	Op      string
	Status  int
	Refused refusal
}

func (e *StatusError) Error() string {
	if e.Refused != notRefused {
		return fmt.Sprintf("sftpgo: %s: HTTP %d: %s", e.Op, e.Status, e.Refused)
	}
	return fmt.Sprintf("sftpgo: %s: HTTP %d", e.Op, e.Status)
}

// Is makes the answers about a file the errors of a file system: absent, or not allowed.
func (e *StatusError) Is(target error) bool {
	switch {
	case e.Refused != notRefused:
		return false
	case target == fs.ErrNotExist:
		return e.Status == http.StatusNotFound
	case target == fs.ErrPermission:
		return e.Status == http.StatusForbidden
	}
	return false
}

// Code is the errorCode of the logs (obs.Coder).
func (e *StatusError) Code() string {
	return map[refusal]string{userRefused: "SFTPGO_USER_REFUSED", keyRefused: "SFTPGO_KEY_REFUSED",
		accountRefused: "SFTPGO_ACCOUNT_REFUSED", addressBanned: "SFTPGO_ADDRESS_BANNED",
		gatewayFull: "SFTPGO_FULL"}[e.Refused]
}

// refusal is what SFTPGo refuses of a call, before it looks at the folders, the gravest last. The
// defender of the gateway counts a user, an account or a key refused against the address of the
// caller, and answers the last one once it banned the address (docs/sftp-gateway.md).
type refusal int

const (
	notRefused     refusal = iota
	gatewayFull            // one connection more than SFTPGo takes now, whoever asks
	userRefused            // SFTPGo has no such user, or the user does not let an API key act as it
	keyRefused             // the API key
	accountRefused         // the sweeper's own account (API.Account), for the reasons of userRefused
	addressBanned          // the address of the connectors
)

func (r refusal) String() string {
	return [...]string{"not refused", "the gateway takes no more connections", "the user is refused", "the API key is refused",
		"the sweeper's account is refused", "the address is banned"}[r]
}

// refusals are the answers of SFTPGo that refuse a call whatever the file it is about, by their whole
// "error" (v2.8.0, internal/httpd: checkAPIKeyAuth and checkConnection). The whole text: an answer
// about a file quotes its path there, which is the partner's text and says nothing of the caller.
var refusals = map[string]struct {
	status int
	refusal
}{
	"your ip address is blocked":                       {http.StatusForbidden, addressBanned},
	"you are not allowed to connect":                   {http.StatusForbidden, gatewayFull},
	"the service is shutting down":                     {http.StatusForbidden, gatewayFull},
	"the provided api key is not valid":                {http.StatusBadRequest, keyRefused},
	"the provided api key is invalid for this request": {http.StatusForbidden, keyRefused},
	"the provided api key cannot be authenticated":     {http.StatusUnauthorized, keyRefused},
}

// refusalIn reads the refusal in an answer of SFTPGo. Any other 401 is taken for the user's.
func refusalIn(status int, body []byte) refusal {
	var answer struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(body, &answer)
	if r, ok := refusals[strings.ToLower(answer.Error)]; ok && r.status == status {
		return r.refusal
	}
	if status == http.StatusUnauthorized {
		return userRefused
	}
	return notRefused
}

// refusalOf is the refusal an error holds, if any: of errors joined, the gravest.
func refusalOf(err error) refusal {
	switch e := err.(type) {
	case nil:
		return notRefused
	case *StatusError:
		return e.Refused
	case interface{ Unwrap() []error }:
		worst := notRefused
		for _, inner := range e.Unwrap() {
			worst = max(worst, refusalOf(inner))
		}
		return worst
	}
	return refusalOf(errors.Unwrap(err))
}

// Silent is an error of a call SFTPGo did not begin to answer: it is down, or hangs, whoever asks. Once
// it answers, what goes wrong is about the folder or the file asked for.
type Silent struct{ error }

func (s Silent) Unwrap() error { return s.error }

// NewClient is the http.Client of an API: SFTPGo has 30 seconds to begin its answer, and 10 minutes to
// give it whole, a large file or the listing of a large folder. It follows no redirect, which would
// carry the key elsewhere.
func NewClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Second
	transport.Proxy = nil // on the private network
	// Before SFTPGo closes an idle connection, after 60 seconds: a call that is not a GET would fail on it.
	transport.IdleConnTimeout = 30 * time.Second
	transport.MaxIdleConnsPerHost = 4 + outboxesAtOnce // the sweeper (Parallel) and the deliveries
	return &http.Client{Timeout: 10 * time.Minute, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

var defaultClient = sync.OnceValue(NewClient)

func (a *API) client() *http.Client {
	if a.Client != nil {
		return a.Client
	}
	return defaultClient()
}

// call is send without a body.
func (a *API) call(ctx context.Context, op, user, method, path string, query url.Values) (*http.Response, error) {
	return a.send(ctx, op, user, method, path, query, nil)
}

// send sends one request about the files of user, whose paths are the "path" and "target" of query.
// The caller closes the body of a 2xx answer. headers are names, each with its value after it.
func (a *API) send(ctx context.Context, op, user, method, path string, query url.Values, body io.Reader, headers ...string) (*http.Response, error) {
	account := ""
	for _, name := range []string{"path", "target"} {
		if !query.Has(name) {
			continue
		}
		as, file, err := a.as(user, query.Get(name))
		if err != nil {
			return nil, fmt.Errorf("sftpgo: %s: %w", op, err)
		}
		account = as
		query.Set(name, file)
	}
	u := strings.TrimSuffix(a.URL, "/") + "/api/v2/user/" + path + "?" + query.Encode()
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-SFTPGO-API-KEY", string(a.Key)+"."+account)
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	resp, err := a.client().Do(req)
	if err != nil {
		err = Silent{fmt.Errorf("sftpgo: %s: %w", op, err)}
		if ctx.Err() == nil {
			a.outboxes.refused(err, notRefused)
		}
		return nil, err
	}
	if resp.StatusCode/100 != 2 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
		refused := refusalIn(resp.StatusCode, body)
		if refused == userRefused && a.Account != "" {
			refused = accountRefused
		}
		err := &StatusError{Op: op, Status: resp.StatusCode, Refused: refused}
		if refused != notRefused {
			a.outboxes.refused(err, refused)
			return nil, err
		}
		a.outboxes.taken()
		return nil, err
	}
	a.outboxes.taken()
	return resp, nil
}

// done ends an answer whose text does not matter: read, so that the connection serves the next call.
func done(resp *http.Response) error {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	return resp.Body.Close()
}

// Walk gives each the entries of a folder of user, in no order, until it returns false. They are read
// as they come: a folder of a million files is never held whole.
func (a *API) Walk(ctx context.Context, user, dir string, each func(Entry) bool) error {
	resp, err := a.call(ctx, "list", user, http.MethodGet, "dirs", url.Values{"path": {dir}})
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	entries := json.NewDecoder(resp.Body)
	if start, err := entries.Token(); err != nil || start != json.Delim('[') {
		return fmt.Errorf("sftpgo: list: not a list of entries: %w", errors.Join(err, resp.Request.Context().Err()))
	}
	for entries.More() {
		var e Entry
		if err := entries.Decode(&e); err != nil {
			return fmt.Errorf("sftpgo: list: %w", err)
		}
		if !each(e) {
			return nil
		}
	}
	if _, err := entries.Token(); err != nil { // the "]", without which the list is cut short
		return fmt.Errorf("sftpgo: list: %w", err)
	}
	return nil
}

// Open returns the content of a file of user, to read as it comes and close, and when the file was
// written, to the second; zero when SFTPGo does not say.
func (a *API) Open(ctx context.Context, user, file string) (io.ReadCloser, time.Time, error) {
	resp, err := a.call(ctx, "download", user, http.MethodGet, "files", url.Values{"path": {file}})
	if err != nil {
		return nil, time.Time{}, err
	}
	modified, _ := http.ParseTime(resp.Header.Get("Last-Modified"))
	return resp.Body, modified, nil
}

// Modified returns when a file of user was written, to the second as a listing gives it; zero when
// SFTPGo does not say. It has no call for it: the first byte is asked for, and the answer's header
// read.
func (a *API) Modified(ctx context.Context, user, file string) (time.Time, error) {
	resp, err := a.send(ctx, "stat", user, http.MethodGet, "files", url.Values{"path": {file}}, nil, "Range", "bytes=0-0")
	var status *StatusError
	if errors.As(err, &status) && status.Status == http.StatusRequestedRangeNotSatisfiable {
		return time.Time{}, nil // an empty file has no first byte
	}
	if err != nil {
		return time.Time{}, err
	}
	_ = resp.Body.Close()
	modified, err := http.ParseTime(resp.Header.Get("Last-Modified"))
	if err != nil {
		return time.Time{}, nil
	}
	return modified, nil
}

// Mkdir creates a folder of user and its parents.
func (a *API) Mkdir(ctx context.Context, user, dir string) error {
	resp, err := a.call(ctx, "mkdir", user, http.MethodPost, "dirs", url.Values{"path": {dir}, "mkdir_parents": {"true"}})
	if err != nil {
		return err
	}
	return done(resp)
}

// Move renames a file of user.
func (a *API) Move(ctx context.Context, user, from, to string) error {
	resp, err := a.call(ctx, "move", user, http.MethodPost, "file-actions/move", url.Values{"path": {from}, "target": {to}})
	if err != nil {
		return err
	}
	return done(resp)
}
