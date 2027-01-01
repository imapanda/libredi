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
	Client  *http.Client // a client with a timeout; 30 s when nil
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

func (a *API) client() *http.Client {
	if a.Client != nil {
		return a.Client
	}
	return &http.Client{Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// call sends one request about the files of user, whose paths are the "path" and "target" of query.
// The caller closes the body of a 2xx answer.
func (a *API) call(ctx context.Context, op, user, method, path string, query url.Values) (*http.Response, error) {
	return a.callWith(ctx, op, user, method, path, query, nil)
}

func (a *API) callWith(ctx context.Context, op, user, method, path string, query url.Values, header http.Header) (*http.Response, error) {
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
	req, err := http.NewRequestWithContext(ctx, method, u, nil)
	if err != nil {
		return nil, err
	}
	maps.Copy(req.Header, header)
	req.Header.Set("X-SFTPGO-API-KEY", string(a.Key)+"."+account)
	resp, err := a.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("sftpgo: %s: %w", op, err)
	}
	if resp.StatusCode/100 != 2 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
		refused := refusalIn(resp.StatusCode, body)
		if refused == userRefused && a.Account != "" {
			refused = accountRefused
		}
		return nil, &StatusError{Op: op, Status: resp.StatusCode, Refused: refused}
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
