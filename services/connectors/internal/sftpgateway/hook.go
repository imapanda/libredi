// Package sftpgateway turns the files partners upload to the SFTP gateway (SFTPGo) into
// Libredi messages.
//
// SFTPGo runs an event rule on every upload into an "in" folder, and another on every file
// renamed into it (a client that uploads under a temporary name, then renames): an HTTP
// action posts the file, as multipart form data, to Hook. Hook checks the caller, writes the file to the
// shared archive, and hands its reference to an Intake (the api's intake by reference,
// POST /messages/archived) with an idempotency key derived from the user, the path, the
// content and the time of SFTPGo's event. It answers 2xx only once the intake
// recorded the message; only then does the next action of the rule move the file to
// "in/.processed". On any other answer the rule moves the file to "in/.waiting", under the time of
// its event and its name, where the Sweeper finds it and sends it with the same key: an upload
// produces one message, even with retries.
// The same file uploaded again, under the same name, is another upload: the api records it as a
// duplicate of the first (#579).
package sftpgateway

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// HookTimeout is how long the hook may read its request and write its answer: above the
// 60 s SFTPGo waits (infra/sftpgo/upload-rule.json), and the 60 s of the intake client,
// rather than the 10 s of the connectors' server, which would lose the answer of a slow
// intake and make SFTPGo count a recorded upload as failed (#421).
const HookTimeout = 75 * time.Second

// SlotWait is how long an upload waits for a slot: half of the 60 s SFTPGo waits for the answer, so
// that one that got its slot at the last moment still has time to be recorded, and one that did not
// gets an answer (503) rather than a cut connection.
const SlotWait = 30 * time.Second

// fieldsTimeout is how long the hook waits for the user, the path and the time, which SFTPGo sends at
// once, before the file.
const fieldsTimeout = 10 * time.Second

// How many uploads wait for a slot at most, of one user and of all. Each holds a connection and a few
// tens of kilobytes here, and an open file in SFTPGo. One more is answered 503 at once, and its file
// waits on the gateway's disk for the sweeper: nothing is lost, and the memory of a busy hour does not
// depend on how many files the partners send.
const (
	waitingPerUser = 64
	waitingInAll   = 512
)

// Upload is one file received by the SFTP gateway.
type Upload struct {
	User           string      // SFTPGo user name, one per partner endpoint or ERP
	Path           string      // virtual path of the file, for example "/in/orders.edi"
	FileName       string      // base name of Path
	Ref            archive.Ref // where the bytes are in the shared archive
	Size           int64
	IdempotencyKey string // the same for every attempt of one upload
}

// Intake records a received file as a message, idempotently on Upload.IdempotencyKey, and
// returns the message id. An error wrapping ErrRejected means retrying will not help.
type Intake interface {
	Receive(ctx context.Context, u Upload) (messageID string, err error)
}

// ErrRejected marks an upload the intake refuses for good (bad request, unknown partner).
var ErrRejected = errors.New("sftpgateway: upload rejected")

// ErrUnnamedUser is an upload of an SFTPGo user sftpGateway.endpoints does not name, refused
// (it wraps ErrRejected): its file waits in its in folder, which the sweeper does not look at, until
// the user is named.
var ErrUnnamedUser = fmt.Errorf("%w: the SFTPGo user has no endpoint in sftpGateway.endpoints", ErrRejected)

// Hook is the http.Handler SFTPGo's upload action calls.
type Hook struct {
	// Refused, when set, is told of each upload the intake refuses for good, with its user.
	Refused func(user string, err error)
	Intake  Intake
	Archive archive.Archive // the shared archive the api reads
	// Username and Password are the HTTP basic credentials of SFTPGo's HTTP action
	// (stored encrypted by SFTPGo). The password is compared in constant time.
	Username string
	Password []byte
	MaxSize  int64 // largest file accepted, 50 MiB when zero (the intake's limit)
	// MaxConcurrent bounds the uploads handled at once, 8 when zero. The others wait for a slot, for
	// SlotWait at most, and the users take turns (turns). Each upload streams its file to the archive,
	// so memory does not grow with the size of the uploads.
	MaxConcurrent int
	Now           func() time.Time // time.Now when nil
	// Answered, when set, is told how each call ended.
	Answered func(Outcome)
	// Log, when set, says why calls do not record their file, each kind once every sayEvery.
	Log *slog.Logger

	once  sync.Once
	turns *turns

	mu   sync.Mutex
	said map[Outcome]time.Time
}

// Outcome is how the hook's call for an upload ended.
type Outcome string

const (
	OutcomeRecorded Outcome = "recorded" // its message is there
	OutcomeRefused  Outcome = "refused"  // for good: the intake, or a file over the limit
	OutcomeUnnamed  Outcome = "unnamed"  // ErrUnnamedUser: nothing takes the user's files until it is named
	OutcomeFailed   Outcome = "failed"   // the archive or the intake did not take it: the sweeper sends it again
	OutcomeCrowded  Outcome = "crowded"  // too many waited for a slot: the sweeper sends it
	OutcomeDenied   Outcome = "denied"   // the password of SFTPGo's rules is not the hook's: the sweeper sends it
	OutcomeInvalid  Outcome = "invalid"  // not a call the rules make, or one cut short: the sweeper sends it
	OutcomeSkipped  Outcome = "skipped"  // not a name to record (Recordable): a rule of an earlier version
)

// Outcomes are all of them.
var Outcomes = []Outcome{OutcomeRecorded, OutcomeRefused, OutcomeUnnamed, OutcomeFailed, OutcomeCrowded, OutcomeDenied, OutcomeInvalid, OutcomeSkipped}

// sayEvery is how often the hook logs one kind of failure: an outage fails every upload the same way.
const sayEvery = time.Minute

// Form fields the SFTPGo action sends (infra/sftpgo/upload-rule.json).
const (
	FieldUser = "user" // {{.Name}}
	FieldPath = "path" // {{.VirtualPath}}, or {{.VirtualTargetPath}} for a rename
	// FieldTime is the time of SFTPGo's event, in nanoseconds: it tells an upload from the same
	// file uploaded again. Left out by the rules loaded before it was added.
	FieldTime = "timestamp" // {{.Timestamp}}
	FieldFile = "file"      // the file itself
)

// ServeHTTP answers 200 with {"messageId": ...} once the intake recorded the file; 401
// for bad credentials, 400 for a malformed request, 413 for a file over MaxSize, 422 when
// the file is not Recordable (a temporary name, or not directly in the in folder) or the
// intake rejects the upload, and 503 when it fails (SFTPGo keeps the file).
func (h *Hook) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		h.answered(OutcomeInvalid, errors.New("not a POST"))
		w.Header().Set("Allow", http.MethodPost)
		problem(w, http.StatusMethodNotAllowed)
		return
	}
	user, pass, ok := r.BasicAuth()
	if !ok || len(h.Password) == 0 ||
		subtle.ConstantTimeCompare([]byte(user), []byte(h.Username)) != 1 ||
		subtle.ConstantTimeCompare([]byte(pass), h.Password) != 1 {
		h.answered(OutcomeDenied, errors.New("sftpgateway: wrong name or password"))
		w.Header().Set("WWW-Authenticate", `Basic realm="libredi"`)
		problem(w, http.StatusUnauthorized)
		return
	}
	h.once.Do(func() { h.turns = newTurns(cmp(h.MaxConcurrent, 8), waitingPerUser, waitingInAll) })
	// First the user, whose turn it is to get a slot; the file stays with SFTPGo meanwhile. Then the
	// time to read the file and to answer starts with the slot, not with the request.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(fieldsTimeout))
	_ = rc.SetWriteDeadline(time.Now().Add(fieldsTimeout + SlotWait + HookTimeout))
	served := false
	defer func() {
		if served {
			h.turns.done()
		}
	}()
	slot := func(user string) error {
		if err := h.turns.take(r.Context(), user, SlotWait); err != nil {
			return err
		}
		served = true
		_ = rc.SetReadDeadline(time.Now().Add(HookTimeout))
		_ = rc.SetWriteDeadline(time.Now().Add(HookTimeout))
		return nil
	}
	limit := h.MaxSize
	if limit <= 0 {
		limit = 50 << 20
	}
	u, status, err := h.readUpload(r.Context(), http.MaxBytesReader(w, r.Body, limit+1<<20), r.Header.Get("Content-Type"), limit, slot)
	if status != 0 {
		switch {
		case errors.Is(err, errCrowded), errors.Is(err, errNoTurn):
			h.answered(OutcomeCrowded, err)
			w.Header().Set("Retry-After", "60")
		case status == http.StatusServiceUnavailable:
			h.answered(OutcomeFailed, err)
		case status == http.StatusRequestEntityTooLarge:
			h.answered(OutcomeRefused, err)
		case status == http.StatusUnprocessableEntity:
			h.answered(OutcomeSkipped, nil)
		default:
			h.answered(OutcomeInvalid, err)
		}
		problem(w, status)
		return
	}
	id, err := h.Intake.Receive(r.Context(), u)
	switch {
	case errors.Is(err, ErrRejected):
		outcome := OutcomeRefused
		if errors.Is(err, ErrUnnamedUser) {
			outcome = OutcomeUnnamed
		}
		h.answered(outcome, nil) // Refused says why
		if h.Refused != nil {
			h.Refused(u.User, err)
		}
		problem(w, http.StatusUnprocessableEntity)
		return
	case err != nil:
		h.answered(OutcomeFailed, err)
		problem(w, http.StatusServiceUnavailable)
		return
	}
	h.answered(OutcomeRecorded, nil)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"messageId": id})
}

// answered counts a call, and logs why it did not record its file: each kind once every sayEvery.
func (h *Hook) answered(o Outcome, why error) {
	if h.Answered != nil {
		h.Answered(o)
	}
	if h.Log == nil || why == nil {
		return
	}
	now := time.Now()
	h.mu.Lock()
	fresh := now.Sub(h.said[o]) >= sayEvery
	if fresh {
		if h.said == nil {
			h.said = map[Outcome]time.Time{}
		}
		h.said[o] = now
	}
	h.mu.Unlock()
	if fresh {
		h.Log.Warn("a call of the SFTP gateway did not record its file, as others may not (said once a minute for each outcome): "+reasons[o],
			append(obs.ErrorFields(why), "outcome", string(o))...)
	}
}

// reasons says what an outcome means to an operator. The text of an error stays out of the logs: it can
// quote a file (docs/adr/0014-what-errors-logs-and-alerts-quote.md).
var reasons = map[Outcome]string{
	OutcomeRefused: "it is over the largest file the connectors take; the sweeper sets it aside",
	OutcomeFailed:  "the archive or the api did not take it; it waits, and the sweeper sends it again",
	OutcomeCrowded: "more uploads came at once than the connectors take; it waits, and the sweeper sends it",
	OutcomeDenied:  "the rules of the gateway have another password than the connectors: run scripts/sftp-gateway.sh rules; it waits, and the sweeper sends it",
	OutcomeInvalid: "the call is not one of the gateway's rules, or was cut short; it waits, and the sweeper sends it",
}

// readUpload parses the multipart form, and, once slot gives the user its turn, writes the file part to
// the archive as it comes, through AtMost: the hook holds a few kilobytes of an upload, whatever its
// size. It returns a non-zero HTTP status on failure, and why.
func (h *Hook) readUpload(ctx context.Context, body io.Reader, contentType string, limit int64, slot func(user string) error) (Upload, int, error) {
	if !strings.HasPrefix(contentType, "multipart/form-data") {
		return Upload{}, http.StatusUnsupportedMediaType, errNotForm
	}
	_, params, err := mimeParams(contentType)
	if err != nil || params["boundary"] == "" {
		return Upload{}, http.StatusBadRequest, errNotForm
	}
	mr := multipart.NewReader(body, params["boundary"])
	var u Upload
	var gotFile bool
	// SFTPGo calls once per upload. So without the event's time each call is an upload.
	now := time.Now
	if h.Now != nil {
		now = h.Now
	}
	when := calledAt(now())
	given := map[string]bool{} // the user, the path and the time parts read so far
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return Upload{}, statusOf(err), err
		}
		switch part.FormName() {
		case FieldUser, FieldPath, FieldTime:
			// Once each, before the file, as SFTPGo sends them: a user or a path given again, or
			// after the file, would not be the one checked before the file was archived.
			if gotFile || given[part.FormName()] {
				return Upload{}, http.StatusBadRequest, errNotForm
			}
			given[part.FormName()] = true
			v, err := io.ReadAll(io.LimitReader(part, 4097))
			if err != nil {
				return Upload{}, statusOf(err), err
			}
			if len(v) > 4096 {
				return Upload{}, http.StatusBadRequest, errNotForm // a name, not a file
			}
			switch part.FormName() {
			case FieldUser:
				u.User = string(v)
			case FieldPath:
				u.Path = string(v)
			case FieldTime:
				nanoseconds, err := strconv.ParseUint(string(v), 10, 63)
				if err != nil {
					return Upload{}, http.StatusBadRequest, errNotForm
				}
				when = eventAt(nanoseconds)
			}
		case FieldFile:
			// One file, after the user and the path, as SFTPGo sends them: nothing is archived
			// for a request that is refused anyway.
			if gotFile || u.User == "" || !strings.HasPrefix(u.Path, "/") ||
				strings.ContainsAny(u.User+u.Path, "\x00\r\n") {
				return Upload{}, http.StatusBadRequest, errNotForm
			}
			// A client's temporary name, or a file renamed out of the in folder, is not a file
			// to record, and is not archived. Any answer but 2xx stops the rule before it moves
			// the file, so a client that uploads "orders.tmp" can rename it to "orders.edi",
			// which the rename rule then posts.
			if !Recordable(u.Path) {
				return Upload{}, http.StatusUnprocessableEntity, nil
			}
			if err := slot(u.User); err != nil {
				return Upload{}, http.StatusServiceUnavailable, err
			}
			ref, size, err := h.Archive.Put(ctx, archive.AtMost(part, limit))
			switch {
			case errors.Is(err, archive.ErrTooLarge):
				return Upload{}, http.StatusRequestEntityTooLarge, err
			case err != nil && statusOf(err) == http.StatusRequestEntityTooLarge:
				return Upload{}, http.StatusRequestEntityTooLarge, err
			case err != nil && errors.Is(err, io.ErrUnexpectedEOF):
				return Upload{}, http.StatusBadRequest, err // a body cut short
			case err != nil:
				return Upload{}, http.StatusServiceUnavailable, err
			}
			u.Ref, u.Size, gotFile = ref, size, true
		}
		_ = part.Close()
	}
	if !gotFile || u.User == "" || !strings.HasPrefix(u.Path, "/") || strings.ContainsAny(u.User+u.Path, "\x00\r\n") {
		return Upload{}, http.StatusBadRequest, errNotForm
	}
	u.FileName = path.Base(u.Path)
	u.IdempotencyKey = uploadKey(u.User, u.Path, string(u.Ref), when)
	return u, 0, nil
}

// errNotForm is a call that is not the form the rules send (infra/sftpgo/upload-rule.json).
var errNotForm = errors.New("sftpgateway: not the form of the gateway's rules")

// uploadKey is the idempotency key of an upload: the user, the path, the content, by its SHA-256
// in hexadecimal (its archive reference), and when: what tells this upload from the same file
// uploaded again (#579). The hook has the time of SFTPGo's event, and so has the sweeper for a file
// of WaitingDir, by its name: one key. For a file left in the in folder itself, it has only the time
// of the file, so the keys differ: it asks the api first for the message of the hook.
func uploadKey(user, path, sha256Hex, when string) string {
	key := sha256.Sum256([]byte(user + "\x00" + path + "\x00" + sha256Hex + "\x00" + when))
	return "sftp:" + hex.EncodeToString(key[:])
}

// eventAt is the "when" of an event of SFTPGo, by its time in nanoseconds.
func eventAt(nanoseconds uint64) string { return "event:" + strconv.FormatUint(nanoseconds, 10) }

// calledAt is the "when" of a call of the hook whose rule does not send the event's time.
func calledAt(t time.Time) string { return "call:" + strconv.FormatInt(t.UnixNano(), 10) }

// leftSince is the "when" of a file the sweeper found in the in folder: its modification time,
// the same at every sweep until another upload replaces the file.
func leftSince(modified time.Time) string { return "file:" + strconv.FormatInt(modified.Unix(), 10) }

func statusOf(err error) int {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return http.StatusRequestEntityTooLarge
	}
	return http.StatusBadRequest
}

func problem(w http.ResponseWriter, status int) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "about:blank", "title": http.StatusText(status), "status": status})
}
