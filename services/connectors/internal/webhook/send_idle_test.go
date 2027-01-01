package webhook

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// The timeout of a webhook is for a receiver that does nothing (#725): one that reads a large file
// slowly, or answers late after it, is waited for; one that stops is not.
func TestTheTimeoutCountsWhileNothingMoves(t *testing.T) {
	const idle = time.Second
	body := bytes.Repeat([]byte("UNB+UNOA:3'"), 1<<20) // more than the buffers of the two sockets hold
	var release chan struct{}                          // ends the handlers of a server that waits
	for name, c := range map[string]struct {
		handler http.HandlerFunc
		sent    bool
	}{
		"reads slowly": {func(w http.ResponseWriter, r *http.Request) {
			buf := make([]byte, 2<<20)
			for {
				if _, err := io.ReadFull(r.Body, buf); err != nil {
					return
				}
				time.Sleep(idle / 4)
			}
		}, true},
		"stops reading": {func(_ http.ResponseWriter, r *http.Request) {
			_, _ = io.CopyN(io.Discard, r.Body, 1<<20)
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}, false},
		"never answers": {func(_ http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			release = make(chan struct{})
			srv := httptest.NewServer(c.handler)
			defer srv.Close()
			defer close(release)
			s, err := NewSender(Config{URL: srv.URL, AllowHTTP: true, Secret: secret.Ref{Env: "S"}, Timeout: config.Duration(idle)},
				func(string) string { return "webhook-secret" }, nil)
			if err != nil {
				t.Fatal(err)
			}
			s.Retry = retry.Policy{MaxAttempts: 1, Initial: time.Millisecond, Max: time.Millisecond}
			started := time.Now()
			_, err = s.Send(t.Context(), "key", "application/edifact", body)
			if (err == nil) != c.sent {
				t.Fatalf("after %v: %v", time.Since(started), err)
			}
			switch took := time.Since(started); {
			case took < idle:
				t.Fatalf("ended in %v, before the timeout: %v", took, err)
			case !c.sent && (!errors.Is(err, os.ErrDeadlineExceeded) && !errors.Is(err, net.ErrClosed) || took > 30*time.Second):
				t.Fatalf("given up after %v: %v, want the timeout", took, err)
			}
		})
	}
}
