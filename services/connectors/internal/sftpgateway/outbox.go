package sftpgateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/remote"
)

// OutDir is the folder of a user that holds the files Libredi has for it. The user takes them from
// there, over SFTP, and deletes them.
const OutDir = "/out"

// ErrNoAccount is an Outbox without the connectors' own account on the gateway: acting as the partner,
// the connectors may not write into its out folder.
var ErrNoAccount = errors.New("sftpgateway: the connectors have no account of their own on the SFTP gateway (sftpGateway.sweep.account)")

// outboxesAtOnce is how many sessions of Outbox an API has at once: the calls of more, with those of the
// sweeper (Parallel), could pass the 20 connections SFTPGo takes from an address (compose.yaml), and the
// refusals would get the connectors banned, the sweeper with them. The others wait.
const outboxesAtOnce = 8

// How long no delivery calls after SFTPGo took no more connections, and after it did not answer.
// refusalPause and banPause say it of the other refusals.
const (
	fullPause   = 5 * time.Second
	silentPause = 10 * time.Second
)

// patience is how long the last calls of a delivery wait for a gateway that is full (whileFull).
const patience = 30 * time.Second

// outboxes is what the deliveries of an API share: their slots, and the time when none may call. Each call
// refused for the key, the account or a ban counts against the address of the connectors, and hundreds
// of deliveries would get it banned, or keep it so, which stops the sweeper too. After one, whoever made
// it, none calls for as long as the sweeper would not; then one asks alone, before the others.
type outboxes struct {
	once       sync.Once
	slots, ask chan struct{}
	now        func() time.Time // time.Now when nil

	mu    sync.Mutex
	known bool      // SFTPGo took the last call
	rest  time.Time // no delivery before
	why   error     // the error of the call after which they rest
}

func (o *outboxes) clock() time.Time {
	if o.now != nil {
		return o.now()
	}
	return time.Now()
}

// refused notes a call SFTPGo refused, or did not answer (notRefused).
func (o *outboxes) refused(err error, r refusal) {
	pause, ok := map[refusal]time.Duration{notRefused: silentPause, gatewayFull: fullPause,
		keyRefused: refusalPause, accountRefused: refusalPause, addressBanned: banPause}[r]
	if !ok {
		return // a user's, when the connectors have no account: no delivery is made
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.known = false
	if until := o.clock().Add(pause); until.After(o.rest) {
		o.rest, o.why = until, err
	}
}

// taken notes a call that SFTPGo took, whatever it answered of the file.
func (o *outboxes) taken() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.known = !o.clock().Before(o.rest)
}

// state says whether SFTPGo is known to take the calls, and fails while no delivery may call.
func (o *outboxes) state() (known bool, err error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.clock().Before(o.rest) {
		return false, fmt.Errorf("sftpgo: no delivery for now, after: %w", o.why)
	}
	return o.known, nil
}

// Resting is how long no delivery calls SFTPGo from now: nothing, or what is left of the time it is given
// after it refused the connectors, was full or did not answer.
func (a *API) Resting() time.Duration {
	o := &a.outboxes
	o.mu.Lock()
	defer o.mu.Unlock()
	return max(o.rest.Sub(o.clock()), 0)
}

// outFolderError is a file the gateway does not take into the out folder of a user: the folder is not
// there yet, or the connectors' account may not write in it. Both are for the operator of the gateway to
// set, and the delivery is tried again meanwhile: unlike on a partner's server, err is not the
// fs.ErrNotExist or fs.ErrPermission that a remote.Pusher gives up on at once.
type outFolderError struct{ err error }

func (e outFolderError) Error() string {
	return "no out folder of the user, or no right of the connectors' account to write there: " + e.err.Error()
}

// Code is the errorCode of the logs (obs.Coder).
func (e outFolderError) Code() string { return "SFTPGO_OUT_FOLDER" }

// Outbox opens the files of an SFTPGo user as a remote.Session, through the API and the account of the
// connectors, so that a remote.Pusher delivers into OutDir with the guarantees it has on a partner's
// own server: a file has its name once it is whole, no file is replaced, and a delivery made again finds
// the one before while it is there.
func (a *API) Outbox(user string) remote.Dialer {
	return func(ctx context.Context) (remote.Session, error) {
		if a.Account == "" {
			return nil, ErrNoAccount
		}
		all := &a.outboxes
		all.once.Do(func() { all.slots, all.ask = make(chan struct{}, outboxesAtOnce), make(chan struct{}, 1) })
		select {
		case all.slots <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		ctx, end := context.WithCancel(ctx)
		o := &outbox{api: a, user: user, ctx: ctx, end: end}
		if err := o.ready(); err != nil {
			_ = o.Close()
			return nil, err
		}
		return o, nil
	}
}

// outbox is a session of calls: it holds no connection between two of them.
type outbox struct {
	api  *API
	user string
	ctx  context.Context // of the session: remote.Session has none in its methods
	end  context.CancelFunc
	over sync.Once
}

// Close ends the session, once or more: a context that ends closes it too (remote.open).
func (o *outbox) Close() error {
	o.end()
	o.over.Do(func() { <-o.api.outboxes.slots })
	return nil
}

// ready waits until SFTPGo is known to take the calls of the connectors: one session asks for all.
func (o *outbox) ready() error {
	all := &o.api.outboxes
	if known, err := all.state(); known || err != nil {
		return err
	}
	select {
	case all.ask <- struct{}{}:
		defer func() { <-all.ask }()
	case <-o.ctx.Done():
		return o.ctx.Err()
	}
	if known, err := all.state(); known || err != nil {
		return err
	}
	_, asked := o.Stat(OutDir) // a folder is no file, and SFTPGo says so: it took the call
	if known, err := all.state(); known || err != nil {
		return err
	}
	return asked
}

// send is API.send, unless no delivery may call now.
func (o *outbox) send(ctx context.Context, op, method, path string, query url.Values, body io.Reader, headers ...string) (*http.Response, error) {
	if _, err := o.api.outboxes.state(); err != nil {
		return nil, err
	}
	return o.api.send(ctx, op, o.user, method, path, query, body, headers...)
}

func (o *outbox) List(dir string) ([]remote.Entry, error) {
	var entries []remote.Entry
	err := o.api.Walk(o.ctx, o.user, dir, func(e Entry) bool {
		entries = append(entries, remote.Entry{Name: e.Name, Size: e.Size, ModTime: e.LastModified, Dir: e.Dir()})
		return true
	})
	return entries, err
}

// Stat asks for the first byte of the file, whose answer gives the size, not for a listing: what a
// delivery costs does not grow with the files the partner leaves in its folder. Not for its head
// either: the answer to a HEAD has no text, which tells a file refused from a gateway that is full.
func (o *outbox) Stat(p string) (remote.Entry, error) {
	e := remote.Entry{Name: path.Base(p)}
	resp, err := o.send(o.ctx, "stat", http.MethodGet, "files", url.Values{"path": {p}}, nil, "Range", "bytes=0-0")
	var status *StatusError
	if errors.As(err, &status) && status.Status == http.StatusRequestedRangeNotSatisfiable {
		return e, nil // the file is there, and empty
	}
	if errors.Is(err, fs.ErrPermission) {
		err = outFolderError{err}
	}
	if err != nil {
		return e, err
	}
	defer func() { _ = done(resp) }()
	_, size, ranged := strings.Cut(resp.Header.Get("Content-Range"), "/")
	if e.Size, err = strconv.ParseInt(size, 10, 64); !ranged || err != nil {
		return e, errors.New("sftpgo: stat: the answer gives no size")
	}
	e.ModTime, _ = http.ParseTime(resp.Header.Get("Last-Modified"))
	return e, nil
}

func (o *outbox) Open(p string) (io.ReadCloser, error) {
	if _, err := o.api.outboxes.state(); err != nil {
		return nil, err
	}
	body, _, err := o.api.Open(o.ctx, o.user, p)
	return body, err
}

// Create writes a new file: the account may not overwrite, so SFTPGo refuses one that exists. What is
// written is there, whole, once Close returns nil.
func (o *outbox) Create(p string) (io.WriteCloser, error) {
	p = shortened(p)
	content, w := io.Pipe()
	answer := make(chan error, 1)
	go func() {
		resp, err := o.send(o.ctx, "upload", http.MethodPost, "files/upload", url.Values{"path": {p}}, content)
		if err == nil {
			err = done(resp)
		}
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) {
			err = outFolderError{err}
		}
		_ = content.Close() // a write that waits ends
		answer <- err
	}()
	return &upload{w: w, end: sync.OnceValue(func() error { return <-answer })}, nil
}

type upload struct {
	w   *io.PipeWriter
	end func() error // waits for the answer of the gateway, and gives its error
}

// Write fails once the gateway answered without reading the whole file, for the reason of its answer.
func (u *upload) Write(p []byte) (int, error) {
	n, err := u.w.Write(p)
	if err != nil {
		if reason := u.end(); reason != nil {
			err = reason
		}
	}
	return n, err
}

func (u *upload) Close() error {
	_ = u.w.Close()
	return u.end()
}

func (o *outbox) Rename(from, to string) error {
	return o.whileFull(o.ctx, func(ctx context.Context) error { return o.api.Move(ctx, o.user, shortened(from), to) })
}

func (o *outbox) Remove(p string) error {
	p = shortened(p)
	// Also after the session's own time is over: a temporary file is not left in the partner's folder.
	return o.whileFull(context.WithoutCancel(o.ctx), func(ctx context.Context) error {
		resp, err := o.api.call(ctx, "remove", o.user, http.MethodDelete, "files", url.Values{"path": {p}})
		if err != nil {
			return err
		}
		return done(resp)
	})
}

// longestUpload is the longest name SFTPGo can be given for an upload: it writes the file as
// ".sftpgo-upload.<20 characters>.<name>" first (v2.8.0, atomic uploads), 36 bytes more, and a name has 255
// at most.
const longestUpload = 255 - 36

// shortened is the temporary name of a remote.Pusher, 36 bytes longer than that of its file, as SFTPGo can
// take it: another one, always the same, when it is over longestUpload.
func shortened(p string) string {
	dir, name := path.Split(p)
	if len(name) <= longestUpload {
		return p
	}
	sum := sha256.Sum256([]byte(name))
	return dir + "." + hex.EncodeToString(sum[:16]) + ".part"
}

// whileFull makes the last call of a delivery, whose file is there already, again and again while the
// gateway takes no more connections, for patience at most: given up, it would leave the file under its
// temporary name, and the delivery send it again.
func (o *outbox) whileFull(ctx context.Context, call func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	for {
		_, err := o.api.outboxes.state()
		if err == nil {
			err = call(ctx)
		}
		if refusalOf(err) != gatewayFull {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(time.Second):
		}
	}
}
