package sftpgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// API is the part of SFTPGo's REST API the sweeper uses: the user APIs (/api/v2/user/...),
// as each user, through an API key of the user scope that is not bound to a user. SFTPGo
// lets such a key act as any user whose "allow_api_key_auth" is on, when ".<user>" ends it.
type API struct {
	URL    string // the REST API of SFTPGo on the private network, such as http://sftp-gateway:8080
	Key    []byte
	Client *http.Client // a client with a timeout; 30 s when nil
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

// Code is the errorCode of the logs (obs.Coder).
func (e *StatusError) Code() string {
	return map[refusal]string{userRefused: "SFTPGO_USER_REFUSED", keyRefused: "SFTPGO_KEY_REFUSED",
		addressBanned: "SFTPGO_ADDRESS_BANNED"}[e.Refused]
}

// refusal is what SFTPGo refuses of a call, before it looks at the folders: the defender of the
// gateway counts the first two against the address of the caller, and answers the third once it
// banned the address (docs/sftp-gateway.md).
type refusal int

const (
	notRefused    refusal = iota
	userRefused           // SFTPGo has no such user, or the user does not let an API key act as it
	keyRefused            // the API key
	addressBanned         // the address of the connectors
)

func (r refusal) String() string {
	return [...]string{"not refused", "the user is refused", "the API key is refused", "the address is banned"}[r]
}

// refusalIn reads the refusal in an answer of SFTPGo (v2.8.0: internal/httpd, checkAPIKeyAuth and
// checkConnection). A 401 whose text is another one is taken for the user's.
func refusalIn(status int, body []byte) refusal {
	var answer struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(body, &answer)
	says := func(text string) bool { return strings.Contains(strings.ToLower(answer.Error), text) }
	switch {
	case status == http.StatusForbidden && says("address is blocked"):
		return addressBanned
	case status == http.StatusUnauthorized && says("user associated"):
		return userRefused
	case (status == http.StatusBadRequest || status == http.StatusUnauthorized || status == http.StatusForbidden) && says("api key"):
		return keyRefused
	case status == http.StatusUnauthorized:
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

func (a *API) client() *http.Client {
	if a.Client != nil {
		return a.Client
	}
	return &http.Client{Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// call sends one request as user. The caller closes the body of a 2xx answer.
func (a *API) call(ctx context.Context, op, user, method, path string, query url.Values) (*http.Response, error) {
	return a.callWith(ctx, op, user, method, path, query, nil)
}

func (a *API) callWith(ctx context.Context, op, user, method, path string, query url.Values, header http.Header) (*http.Response, error) {
	if user == "" || strings.ContainsAny(user, "\x00\r\n") {
		return nil, fmt.Errorf("sftpgo: %s: invalid user name", op)
	}
	u := strings.TrimSuffix(a.URL, "/") + "/api/v2/user/" + path + "?" + query.Encode()
	req, err := http.NewRequestWithContext(ctx, method, u, nil)
	if err != nil {
		return nil, err
	}
	maps.Copy(req.Header, header)
	req.Header.Set("X-SFTPGO-API-KEY", string(a.Key)+"."+user)
	resp, err := a.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("sftpgo: %s: %w", op, err)
	}
	if resp.StatusCode/100 != 2 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
		return nil, &StatusError{Op: op, Status: resp.StatusCode, Refused: refusalIn(resp.StatusCode, body)}
	}
	return resp, nil
}

// List returns the entries of a folder of user.
func (a *API) List(ctx context.Context, user, dir string) ([]Entry, error) {
	resp, err := a.call(ctx, "list", user, http.MethodGet, "dirs", url.Values{"path": {dir}})
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	var entries []Entry
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxListing)).Decode(&entries); err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, fmt.Errorf("sftpgo: list: the listing is larger than %d MiB: too many files to sweep", maxListing>>20)
		}
		return nil, fmt.Errorf("sftpgo: list: %w", err)
	}
	return entries, nil
}

// Open returns the content of a file of user, to read as it comes and close.
func (a *API) Open(ctx context.Context, user, file string) (io.ReadCloser, error) {
	resp, err := a.call(ctx, "download", user, http.MethodGet, "files", url.Values{"path": {file}})
	if err != nil {
		return nil, err
	}
	return resp.Body, nil
}

// Modified returns when a file of user was written, to the second as a listing gives it; zero when
// SFTPGo does not say. It has no call for it: the first byte is asked for, and the answer's header
// read.
func (a *API) Modified(ctx context.Context, user, file string) (time.Time, error) {
	resp, err := a.callWith(ctx, "stat", user, http.MethodGet, "files", url.Values{"path": {file}}, http.Header{"Range": {"bytes=0-0"}})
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

// maxListing bounds the JSON of one listing: about 100 000 files.
const maxListing = 16 << 20

// Mkdir creates a folder of user and its parents.
func (a *API) Mkdir(ctx context.Context, user, dir string) error {
	resp, err := a.call(ctx, "mkdir", user, http.MethodPost, "dirs", url.Values{"path": {dir}, "mkdir_parents": {"true"}})
	if err != nil {
		return err
	}
	return resp.Body.Close()
}

// Move renames a file of user.
func (a *API) Move(ctx context.Context, user, from, to string) error {
	resp, err := a.call(ctx, "move", user, http.MethodPost, "file-actions/move", url.Values{"path": {from}, "target": {to}})
	if err != nil {
		return err
	}
	return resp.Body.Close()
}
