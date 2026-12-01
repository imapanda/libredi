package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// Received is one verified inbound webhook, its body stored in the archive.
type Received struct {
	Endpoint       string
	Ref            archive.Ref
	Size           int64
	ContentType    string
	IdempotencyKey string
}

// Receiver is an http.Handler for one inbound webhook endpoint.
type Receiver struct {
	Endpoint string
	Secrets  [][]byte      // current and, while rotating, previous secret
	Window   time.Duration // replay window, 5 minutes when zero
	MaxBody  int64         // bytes, 10 MiB when zero
	Archive  archive.Archive
	// Deliver hands the file over. It must be idempotent on the idempotency key and on
	// Ref: a sender retries until it gets a 2xx.
	Deliver func(ctx context.Context, r Received) error
	Now     func() time.Time
}

// ServeHTTP answers 202 with the archive reference, 401 for a bad or stale signature,
// 413 for a body over MaxBody, and 503 when the archive or delivery fails (retry later).
func (rc *Receiver) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		problem(w, http.StatusMethodNotAllowed)
		return
	}
	limit, window, now := rc.MaxBody, rc.Window, time.Now
	if limit <= 0 {
		limit = 10 << 20
	}
	if window <= 0 {
		window = 5 * time.Minute
	}
	if rc.Now != nil {
		now = rc.Now
	}
	// Check the timestamp before reading a body that may be large.
	if err := Verify(r.Header, nil, nil, window, now()); errors.Is(err, ErrStale) || errors.Is(err, ErrMissingSignature) {
		problem(w, http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			problem(w, http.StatusRequestEntityTooLarge)
		} else {
			problem(w, http.StatusBadRequest)
		}
		return
	}
	if err := Verify(r.Header, body, rc.Secrets, window, now()); err != nil {
		problem(w, http.StatusUnauthorized)
		return
	}
	ref, size, err := rc.Archive.Put(r.Context(), bytes.NewReader(body))
	if err != nil {
		problem(w, http.StatusServiceUnavailable)
		return
	}
	got := Received{
		Endpoint: rc.Endpoint, Ref: ref, Size: size,
		ContentType: r.Header.Get("Content-Type"), IdempotencyKey: r.Header.Get(HeaderIdempotency),
	}
	if err := rc.Deliver(r.Context(), got); err != nil {
		problem(w, http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]string{"archiveSha256": string(ref)})
}

func problem(w http.ResponseWriter, status int) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "about:blank", "title": http.StatusText(status), "status": status})
}
