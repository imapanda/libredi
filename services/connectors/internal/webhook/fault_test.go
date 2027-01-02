package webhook

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// What a webhook does with a receiver that answers badly, late or never (#610). Only a whole 2xx
// status is a delivery; anything that is not an answer is tried again under the same key, since
// the receiver may have the file already.
func TestSendToAReceiverThatMisbehaves(t *testing.T) {
	raw := func(answer string) http.HandlerFunc { // writes answer, then closes the connection
		return func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			conn, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer func(c net.Conn, b *bufio.ReadWriter) { _ = b.Flush(); _ = c.Close() }(conn, buf)
			_, _ = buf.WriteString(answer)
		}
	}
	silent := func(r *http.Request) { _, _ = io.Copy(io.Discard, r.Body); <-r.Context().Done() }
	for name, tc := range map[string]struct {
		receiver http.HandlerFunc
		attempts int
		err      bool
	}{
		"closes without an answer":    {raw(""), 3, true},
		"closes in the middle of 200": {raw("HTTP/1.1 2"), 3, true},
		"answers what is not HTTP":    {raw("220 smtp ready\r\n"), 3, true},
		"never answers":               {func(_ http.ResponseWriter, r *http.Request) { silent(r) }, 3, true},
		"200, then closes its body":   {raw("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nok"), 1, false},
		"200, then a body without end": {func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_ = http.NewResponseController(w).Flush()
			silent(r)
		}, 1, false},
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			var keys []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				keys = append(keys, r.Header.Get(HeaderIdempotency))
				mu.Unlock()
				tc.receiver(w, r)
			}))
			defer srv.Close()
			s, err := NewSender(Config{URL: srv.URL, AllowHTTP: true, Secret: secret.Ref{Env: "HOOK_SECRET"},
				Timeout: config.Duration(300 * time.Millisecond)}, env, nil)
			if err != nil {
				t.Fatal(err)
			}
			s.Retry = fastRetry
			started := time.Now()
			res, err := s.Send(t.Context(), "delivery-1", "application/edifact", []byte("UNH+1+ORDERS'"))
			if took := time.Since(started); took > 30*time.Second {
				t.Errorf("took %v, its timeout is 300 ms", took)
			}
			if (err != nil) != tc.err || res.Attempts != tc.attempts {
				t.Errorf("%+v, %v; want %d attempts, an error: %v", res, err, tc.attempts, tc.err)
			}
			if retry.IsPermanent(err) || errors.As(err, new(StatusError)) {
				t.Errorf("%v: no answer is not a refusal: the job must be tried again", err)
			}
			mu.Lock()
			defer mu.Unlock()
			if want := slices.Repeat([]string{"delivery-1"}, tc.attempts); !slices.Equal(keys, want) {
				t.Errorf("the receiver saw the keys %q, want %q", keys, want)
			}
		})
	}
}
