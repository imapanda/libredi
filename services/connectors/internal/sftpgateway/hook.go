// Package sftpgateway turns the files partners upload to the SFTP gateway (SFTPGo) into
// Libredi messages.
//
// SFTPGo runs an event rule on every upload into an "in" folder: an HTTP action posts the
// file, as multipart form data, to Hook. Hook checks the caller, writes the file to the
// shared archive, and hands its reference to an Intake (the api's intake by reference,
// POST /messages/archived) with an idempotency key derived from the user, the path and
// the content. It answers 2xx only once the intake
// recorded the message; only then does the next action of the rule move the file to
// "in/.processed". On any other answer the file stays in "in", and sending it again gives
// the same idempotency key, hence the same message: an upload produces one message, even
// with retries.
package sftpgateway

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"path"
	"strings"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// Upload is one file received by the SFTP gateway.
type Upload struct {
	User           string      // SFTPGo user name, one per partner endpoint or ERP
	Path           string      // virtual path of the file, for example "/in/orders.edi"
	FileName       string      // base name of Path
	Ref            archive.Ref // where the bytes are in the shared archive
	Size           int64
	IdempotencyKey string // the same for every attempt of one upload

	body []byte // read from the request, until it is archived
}

// Intake records a received file as a message, idempotently on Upload.IdempotencyKey, and
// returns the message id. An error wrapping ErrRejected means retrying will not help.
type Intake interface {
	Receive(ctx context.Context, u Upload) (messageID string, err error)
}

// ErrRejected marks an upload the intake refuses for good (bad request, unknown partner).
var ErrRejected = errors.New("sftpgateway: upload rejected")

// Hook is the http.Handler SFTPGo's upload action calls.
type Hook struct {
	Intake  Intake
	Archive archive.Archive // the shared archive the api reads
	// Username and Password are the HTTP basic credentials of SFTPGo's HTTP action
	// (stored encrypted by SFTPGo). The password is compared in constant time.
	Username string
	Password []byte
	MaxSize  int64 // largest file accepted, 50 MiB when zero (the intake's limit)
}

// Form fields the SFTPGo action sends (infra/sftpgo/upload-rule.json).
const (
	FieldUser = "user" // {{.Name}}
	FieldPath = "path" // {{.VirtualPath}}
	FieldFile = "file" // the file itself
)

// ServeHTTP answers 200 with {"messageId": ...} once the intake recorded the file; 401
// for bad credentials, 400 for a malformed request, 413 for a file over MaxSize, 422 when
// the intake rejects the upload, and 503 when it fails (SFTPGo keeps the file).
func (h *Hook) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		problem(w, http.StatusMethodNotAllowed)
		return
	}
	user, pass, ok := r.BasicAuth()
	if !ok || len(h.Password) == 0 ||
		subtle.ConstantTimeCompare([]byte(user), []byte(h.Username)) != 1 ||
		subtle.ConstantTimeCompare([]byte(pass), h.Password) != 1 {
		w.Header().Set("WWW-Authenticate", `Basic realm="libredi"`)
		problem(w, http.StatusUnauthorized)
		return
	}
	limit := h.MaxSize
	if limit <= 0 {
		limit = 50 << 20
	}
	u, status := readUpload(http.MaxBytesReader(w, r.Body, limit+1<<20), r.Header.Get("Content-Type"), limit)
	if status != 0 {
		problem(w, status)
		return
	}
	ref, size, err := h.Archive.Put(r.Context(), bytes.NewReader(u.body))
	switch {
	case errors.Is(err, archive.ErrTooLarge):
		problem(w, http.StatusRequestEntityTooLarge)
		return
	case err != nil:
		problem(w, http.StatusServiceUnavailable)
		return
	}
	u.Ref, u.Size, u.body = ref, size, nil
	id, err := h.Intake.Receive(r.Context(), u)
	switch {
	case errors.Is(err, ErrRejected):
		problem(w, http.StatusUnprocessableEntity)
		return
	case err != nil:
		problem(w, http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"messageId": id})
}

// readUpload parses the multipart form. It returns a non-zero HTTP status on failure.
func readUpload(body io.Reader, contentType string, limit int64) (Upload, int) {
	if !strings.HasPrefix(contentType, "multipart/form-data") {
		return Upload{}, http.StatusUnsupportedMediaType
	}
	_, params, err := mimeParams(contentType)
	if err != nil || params["boundary"] == "" {
		return Upload{}, http.StatusBadRequest
	}
	mr := multipart.NewReader(body, params["boundary"])
	var u Upload
	var gotFile bool
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return Upload{}, statusOf(err)
		}
		switch part.FormName() {
		case FieldUser, FieldPath:
			v, err := io.ReadAll(io.LimitReader(part, 4096))
			if err != nil {
				return Upload{}, statusOf(err)
			}
			if part.FormName() == FieldUser {
				u.User = string(v)
			} else {
				u.Path = string(v)
			}
		case FieldFile:
			var buf bytes.Buffer
			n, err := io.Copy(&buf, io.LimitReader(part, limit+1))
			if err != nil {
				return Upload{}, statusOf(err)
			}
			if n > limit {
				return Upload{}, http.StatusRequestEntityTooLarge
			}
			u.body, gotFile = buf.Bytes(), true
		}
		_ = part.Close()
	}
	if !gotFile || u.User == "" || !strings.HasPrefix(u.Path, "/") || strings.ContainsAny(u.User+u.Path, "\x00\r\n") {
		return Upload{}, http.StatusBadRequest
	}
	u.FileName = path.Base(u.Path)
	sum := sha256.Sum256(u.body)
	key := sha256.Sum256([]byte(u.User + "\x00" + u.Path + "\x00" + hex.EncodeToString(sum[:])))
	u.IdempotencyKey = "sftp:" + hex.EncodeToString(key[:])
	return u, 0
}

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
