// Package conntest checks an endpoint step by step, for the "test the connection" button of
// the console (contracts/openapi/connectors.yaml): name resolution, TCP, TLS or the SSH host
// key, authentication, listing the folder and, on request, writing to it. Each step reports
// its duration and, when it fails, a code and a generic message: never what a server
// answered, never a secret, never a file name.
package conntest

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
)

// Request is an EndpointTest of the contract.
type Request struct {
	Kind     string          `json:"kind"`
	Settings json.RawMessage `json:"settings"`
	Write    bool            `json:"write,omitempty"`
	// EndpointID is the api's id of the endpoint tested, which the settings' stored secrets
	// ({"stored": "<field>"}) belong to.
	EndpointID string `json:"endpointId,omitempty"`
	// Name and Environment are those of the endpoint, for an account of the SFTP gateway: the
	// configuration gives its users the names of their endpoints.
	Name        string `json:"name,omitempty"`
	Environment string `json:"environment,omitempty"`
}

// Step is an EndpointTestStep of the contract.
type Step struct {
	Step                string     `json:"step"`
	OK                  bool       `json:"ok"`
	DurationMs          int64      `json:"durationMs"`
	Code                string     `json:"code,omitempty"`
	Message             string     `json:"message,omitempty"`
	CertificateNotAfter *time.Time `json:"certificateNotAfter,omitempty"`
	DaysLeft            *int       `json:"daysLeft,omitempty"`
	HostKeyFingerprint  string     `json:"hostKeyFingerprint,omitempty"`
	FileCount           *int       `json:"fileCount,omitempty"`
}

// Result is an EndpointTestResult of the contract.
type Result struct {
	OK         bool   `json:"ok"`
	DurationMs int64  `json:"durationMs"`
	Steps      []Step `json:"steps"`
}

// Failure codes, each with its generic message.
var messages = map[string]string{
	"SECRET_UNAVAILABLE":     "A secret the endpoint names is not available to the connectors.",
	"DNS_FAILED":             "The host name does not resolve.",
	"CONNECT_FAILED":         "The server does not accept connections on this port.",
	"DESTINATION_FORBIDDEN":  "The destination is not allowed for outbound connections.",
	"TIMEOUT":                "The server did not answer in time.",
	"TLS_EXPIRED":            "The server's certificate has expired.",
	"TLS_UNTRUSTED":          "The server's certificate is not trusted (unknown authority or wrong name).",
	"TLS_FAILED":             "The TLS handshake failed.",
	"HOST_KEY_MISMATCH":      "The server's SSH host key is not the pinned one.",
	"SSH_FAILED":             "The SSH handshake failed.",
	"AUTHENTICATION_FAILED":  "The server refused the credentials.",
	"FOLDER_MISSING":         "The folder does not exist.",
	"PERMISSION_DENIED":      "The account may not do this in the folder.",
	"LIST_FAILED":            "The folder could not be listed.",
	replies.Code:             "The server answered with more than the connectors read: a folder with too many files, or not a server of this kind.",
	"WRITE_FAILED":           "A test file could not be written and removed.",
	"GATEWAY_NOT_SET":        "The connectors have no SFTP gateway in their configuration, or no account of their own on it (sftpGateway.sweep.account).",
	"GATEWAY_USER_UNKNOWN":   "No user of the SFTP gateway has this endpoint in the connectors' configuration (sftpGateway.endpoints).",
	"GATEWAY_USER_SHARED":    "Several users of the SFTP gateway have this endpoint: no file can be delivered to it. Give each its own.",
	"GATEWAY_FOLDER_MISSING": "The user of this endpoint has no in/ or no out/ on the SFTP gateway: scripts/sftp-gateway.sh user <name> makes both.",
	"GATEWAY_RIGHTS":         "The connectors' account lacks a right in the folders of this user: run scripts/sftp-gateway.sh sweeper.",
	"GATEWAY_FULL":           "The SFTP gateway takes no more connections now.",
	"GATEWAY_BANNED":         "The SFTP gateway has banned the connectors, which leave it alone for an hour: docker compose restart sftp-gateway connectors ends both.",
	"GATEWAY_REFUSED":        "The SFTP gateway refuses the connectors' key or account: run scripts/sftp-gateway.sh sweeper, then restart the connectors.",
	"SHADOW_MODE":            "This installation is in shadow mode: it reaches no endpoint, and writes to none.",
}

// ErrBadRequest means the request does not describe a testable endpoint (a 400).
var ErrBadRequest = errors.New("conntest: invalid endpoint test")

// DefaultTimeout is the longest a test takes, so that its answer leaves within the 10 s of the
// contract and of the server's write timeout (server.DefaultTimeouts).
const DefaultTimeout = 9 * time.Second

// Tester runs endpoint tests.
type Tester struct {
	Getenv func(string) string
	// Timeout bounds the whole test; DefaultTimeout when zero.
	Timeout time.Duration
	// AllowedDirs are the folders a test may read files from (secrets, CA bundles, known
	// hosts) and test as drop folders, symbolic links resolved; DefaultAllowedDirs when nil.
	AllowedDirs []string
	// Pins are the variables and files the endpoints of the configuration name, each with the
	// endpoints that use it (PinsFrom): a test reads one only for a test of such an endpoint,
	// by its id, connecting where, and as, it does. AllowedEnvPrefixes opens the variables no
	// endpoint names, for endpoints not configured yet; AllowedEnvs, the same for a list of
	// names, which only the tests set; AllowedDirs, the files no endpoint names. The service's own
	// variables are always refused (forbiddenEnv).
	Pins               Pins
	AllowedEnvs        []string
	AllowedEnvPrefixes []string
	// Opener opens the stored secrets a request may use; nil refuses every request that has
	// one. Endpoints maps the id of each endpoint of the connectors' configuration to its
	// destination (DestinationsFrom): a stored secret is only used for a test of that
	// destination.
	Opener    Opener
	Endpoints map[string]Destination
	// Gateway is the SFTP gateway of the configuration; nil without one.
	Gateway *Gateway
	// Shadow is the shadow mode of the service (docs/pilot.md): a test reaches no server, and writes
	// no file into a folder.
	Shadow bool
}

// run collects the steps of one test.
type run struct {
	ctx   context.Context
	steps []Step
	start time.Time
	conns []*replies.Conn // those the test opened itself
}

// limit bounds what the server of a connection of the test may answer. The libraries do not all
// keep the error of their connection: step looks at the connections for it.
func (r *run) limit(conn net.Conn, n int64) net.Conn {
	c := replies.Limit(conn, n)
	r.conns = append(r.conns, c)
	return c
}

// step runs fn as the named step; fn returns the step's details, or a failure code.
// It reports whether the step passed, so the caller stops at the first failure.
func (r *run) step(name string, fn func(s *Step) string) bool {
	s := Step{Step: name}
	began := time.Now()
	code := fn(&s)
	if code == "" && r.ctx.Err() != nil {
		code = "TIMEOUT"
	}
	if code != "" && slices.ContainsFunc(r.conns, (*replies.Conn).Exceeded) {
		code = replies.Code
	}
	s.DurationMs = time.Since(began).Milliseconds()
	if code != "" {
		s.Code, s.Message = code, messages[code]
	} else {
		s.OK = true
	}
	r.steps = append(r.steps, s)
	return s.OK
}

func (r *run) result() Result {
	ok := len(r.steps) > 0
	for _, s := range r.steps {
		ok = ok && s.OK
	}
	return Result{OK: ok, DurationMs: time.Since(r.start).Milliseconds(), Steps: r.steps}
}

// Run tests the endpoint. It returns ErrBadRequest when the request itself is wrong; a
// failing endpoint is a Result with ok false.
func (t *Tester) Run(ctx context.Context, req Request) (Result, error) {
	timeout := t.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	r := &run{ctx: ctx, start: time.Now()}
	var err error
	if t.Shadow && req.Kind != "local-folder" {
		// Every kind but the one that reaches no server, before a name is resolved or a secret read.
		r.step("dns", func(*Step) string { return "SHADOW_MODE" })
		return r.result(), nil
	}
	switch req.Kind {
	case "sftp-remote":
		err = t.sftp(r, req)
	case "ftp-remote":
		err = t.ftp(r, req)
	case "local-folder":
		err = t.folder(r, req)
	case "http-webhook":
		err = t.webhook(r, req)
	case "mailbox":
		err = t.mailbox(r, req)
	case "sftp-folder":
		err = t.gateway(r, req)
	default:
		err = fmt.Errorf("%w: kind %q cannot be tested here", ErrBadRequest, req.Kind)
	}
	if err != nil {
		return Result{}, err
	}
	return r.result(), nil
}

func decode(raw json.RawMessage, into any) error {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		return fmt.Errorf("%w: settings: %v", ErrBadRequest, err)
	}
	return nil
}

// network runs the dns and tcp steps against host:port, and returns the open connection,
// or nil when a step failed.
func (r *run) network(host string, port int) net.Conn {
	if !r.step("dns", func(*Step) string {
		if net.ParseIP(host) != nil {
			return ""
		}
		if _, err := net.DefaultResolver.LookupHost(r.ctx, host); err != nil {
			return timeoutOr(r.ctx, "DNS_FAILED")
		}
		return ""
	}) {
		return nil
	}
	var conn net.Conn
	r.step("tcp", func(*Step) string {
		var err error
		conn, err = egress.Dial(r.ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)), 0)
		if err != nil {
			return connectFailure(r.ctx, err)
		}
		// A test reads answers and one listing, never a file.
		conn = r.limit(conn, replies.Listing)
		return ""
	})
	return conn
}

// kindLabel is the kind for the logs: one of the kinds tested, never a value of the
// request copied as it came.
func kindLabel(kind string) string {
	switch kind {
	case "sftp-remote":
		return "sftp-remote"
	case "ftp-remote":
		return "ftp-remote"
	case "local-folder":
		return "local-folder"
	case "http-webhook":
		return "http-webhook"
	case "mailbox":
		return "mailbox"
	case "sftp-folder":
		return "sftp-folder"
	}
	return "other"
}

// connectFailure is the code of a failed connection: refused by the destination guard,
// timed out, or not accepted.
func connectFailure(ctx context.Context, err error) string {
	switch {
	case errors.Is(err, egress.ErrForbidden):
		return "DESTINATION_FORBIDDEN"
	case errors.Is(err, replies.ErrTooLong):
		return replies.Code
	}
	return timeoutOr(ctx, "CONNECT_FAILED")
}

func timeoutOr(ctx context.Context, code string) string {
	if ctx.Err() != nil {
		return "TIMEOUT"
	}
	return code
}

// fsCode maps an error of a folder operation to a code.
func fsCode(err error, fallback string) string {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "FOLDER_MISSING"
	case errors.Is(err, fs.ErrPermission):
		return "PERMISSION_DENIED"
	case errors.Is(err, replies.ErrTooLong):
		return replies.Code
	default:
		return fallback
	}
}

// testName is the name of the temporary file of the write step.
func testName() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return ".libredi-test-" + hex.EncodeToString(b)
}

func intPtr(n int) *int { return &n }

// folder tests a local drop folder: listing and, on request, writing.
func (t *Tester) folder(r *run, req Request) error {
	var s struct {
		Dir string `json:"dir"`
	}
	if err := decode(req.Settings, &s); err != nil {
		return err
	}
	if !strings.HasPrefix(s.Dir, "/") {
		return fmt.Errorf("%w: dir must be an absolute path", ErrBadRequest)
	}
	if err := t.allowFile(&s.Dir); err != nil {
		return err
	}
	// The drop folder of an endpoint is listed, and written to, for a test of that endpoint only.
	if pins, named := pinsOf(t.Pins.Dirs, s.Dir); named && !ownedBy(pins, req.EndpointID) {
		return errPath
	}
	var root *os.Root
	ok := r.step("list", func(st *Step) string {
		var err error
		if root, err = os.OpenRoot(s.Dir); err != nil {
			return fsCode(err, "LIST_FAILED")
		}
		d, err := root.Open(".")
		if err != nil {
			return fsCode(err, "LIST_FAILED")
		}
		entries, err := d.ReadDir(-1)
		_ = d.Close()
		if err != nil {
			return fsCode(err, "LIST_FAILED")
		}
		n := 0
		for _, e := range entries {
			if e.Type().IsRegular() {
				n++
			}
		}
		st.FileCount = intPtr(n)
		return ""
	})
	if root != nil {
		defer func() { _ = root.Close() }()
	}
	if ok && req.Write {
		r.step("write", func(*Step) string {
			if t.Shadow {
				return "SHADOW_MODE"
			}
			name := testName()
			f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return fsCode(err, "WRITE_FAILED")
			}
			_, werr := f.Write([]byte("libredi connection test\n"))
			cerr := f.Close()
			rerr := root.Remove(name)
			if err := errors.Join(werr, cerr, rerr); err != nil {
				return fsCode(err, "WRITE_FAILED")
			}
			return ""
		})
	}
	return nil
}

// Handler serves POST /v1/endpoints/test for the api, with the shared service secret.
type Handler struct {
	Tester *Tester
	Secret []byte // the service secret; an empty one refuses every call
	Log    *slog.Logger
}

// SecretFromEnv reads the service secret from CONNECTORS_API_SECRET or the file named by
// CONNECTORS_API_SECRET_FILE; nil when neither is set.
func SecretFromEnv(getenv func(string) string) ([]byte, error) {
	if v := getenv("CONNECTORS_API_SECRET"); v != "" {
		return []byte(v), nil
	}
	if f := getenv("CONNECTORS_API_SECRET_FILE"); f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			return nil, fmt.Errorf("CONNECTORS_API_SECRET_FILE: %w", err)
		}
		if v := strings.TrimRight(string(b), "\r\n"); v != "" {
			return []byte(v), nil
		}
		return nil, errors.New("CONNECTORS_API_SECRET_FILE is empty")
	}
	return nil, nil
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		problem(w, http.StatusMethodNotAllowed, "")
		return
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	// Compare digests, so the comparison takes the same time whatever the lengths.
	got, want := sha256.Sum256([]byte(token)), sha256.Sum256(h.Secret)
	if !ok || len(h.Secret) == 0 || subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
		problem(w, http.StatusUnauthorized, "")
		return
	}
	var req Request
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || len(req.Settings) == 0 {
		problem(w, http.StatusBadRequest, "The request is not an endpoint test.")
		return
	}
	res, err := h.Tester.Run(r.Context(), req)
	if err != nil {
		// A fixed text: the details of a bad request quote the request itself.
		problem(w, http.StatusBadRequest, "The kind cannot be tested here, or the settings do not fit it.")
		return
	}
	failed := ""
	for _, s := range res.Steps {
		if !s.OK {
			failed = s.Step + " " + s.Code
		}
	}
	log := h.Log
	if log == nil {
		log = slog.Default()
	}
	log.Info("endpoint tested", "kind", kindLabel(req.Kind), "ok", res.OK, "failed", failed, "durationMs", res.DurationMs)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_ = json.NewEncoder(w).Encode(res)
}

func problem(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	body := map[string]any{"type": "about:blank", "title": http.StatusText(status), "status": status}
	if detail != "" {
		body["detail"] = detail
	}
	_ = json.NewEncoder(w).Encode(body)
}
