package sftpgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

// StatusError is an answer of SFTPGo other than 2xx. Its text holds the status only: the
// body could quote a path.
type StatusError struct {
	Op     string
	Status int
}

func (e *StatusError) Error() string { return fmt.Sprintf("sftpgo: %s: HTTP %d", e.Op, e.Status) }

// ErrTooLarge means a file is larger than the limit given to Download.
var ErrTooLarge = errors.New("sftpgo: file too large")

func (a *API) client() *http.Client {
	if a.Client != nil {
		return a.Client
	}
	return &http.Client{Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// call sends one request as user. The caller closes the body of a 2xx answer.
func (a *API) call(ctx context.Context, op, user, method, path string, query url.Values) (*http.Response, error) {
	if user == "" || strings.ContainsAny(user, "\x00\r\n") {
		return nil, fmt.Errorf("sftpgo: %s: invalid user name", op)
	}
	u := strings.TrimSuffix(a.URL, "/") + "/api/v2/user/" + path + "?" + query.Encode()
	req, err := http.NewRequestWithContext(ctx, method, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-SFTPGO-API-KEY", string(a.Key)+"."+user)
	resp, err := a.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("sftpgo: %s: %w", op, err)
	}
	if resp.StatusCode/100 != 2 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
		return nil, &StatusError{Op: op, Status: resp.StatusCode}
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

// Download returns the content of a file of user, of at most limit bytes (ErrTooLarge).
func (a *API) Download(ctx context.Context, user, file string, limit int64) ([]byte, error) {
	resp, err := a.call(ctx, "download", user, http.MethodGet, "files", url.Values{"path": {file}})
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("sftpgo: download: %w", err)
	}
	if int64(len(body)) > limit {
		return nil, ErrTooLarge
	}
	return body, nil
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
