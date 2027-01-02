// Package server holds the HTTP plumbing shared by the connectors entry point:
// the /healthz handler, graceful serving and the container health probe.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// New returns a handler that only answers GET and HEAD /healthz: liveness of the process.
func New(service string) http.Handler {
	body, err := json.Marshal(api.Health{Status: api.HealthStatusOk, Service: service})
	if err != nil {
		panic(err) // a struct of two strings always marshals
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			writeProblem(w, http.StatusNotFound)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			writeProblem(w, http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(body)
		}
	})
}

// Guarded logs the bug that a request meets, where it is and nothing of what the request or a
// partner's server said, and closes its connection: the caller gets no answer, and the others go on.
func Guarded(handler http.Handler, log *slog.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		err := obs.Caught(func() error { handler.ServeHTTP(w, r); return nil })
		if err == nil {
			return
		}
		var bug *obs.PanicError
		if !errors.As(err, &bug) || bug.Value != http.ErrAbortHandler {
			obs.LogError(r.Context(), log, "a request met a bug", err)
		}
		panic(http.ErrAbortHandler) // net/http closes the connection, and logs nothing
	})
}

func writeProblem(w http.ResponseWriter, status int) {
	body, err := json.Marshal(api.Problem{Type: "about:blank", Title: http.StatusText(status), Status: status})
	if err != nil {
		panic(err)
	}
	w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// Timeouts bound what a client of the server may take, so that one that sends or reads slowly
// holds nothing for long. A handler that needs more sets its own (sftpgateway.HookTimeout).
type Timeouts struct {
	Header time.Duration // sending the headers
	Read   time.Duration // sending the whole request
	Write  time.Duration // from the end of the headers to the end of the answer
	Idle   time.Duration // between two requests of a connection
}

// DefaultTimeouts are those of the service: its callers are the api, SFTPGo and the health
// check, on the internal network, with small requests. Write counts from the headers: it covers
// a body sent as slowly as Read allows, then a whole connection test.
var DefaultTimeouts = Timeouts{Header: 5 * time.Second, Read: 10 * time.Second, Write: 20 * time.Second, Idle: 30 * time.Second}

// MaxHeaderBytes is the largest request line and headers.
const MaxHeaderBytes = 1 << 16

// ErrCut is the error of Serve when requests were still not answered at the end of the shutdown:
// their connections were cut. Nothing else is wrong.
var ErrCut = errors.New("requests were cut: they were not over in time")

// Serve answers requests on listener until ctx is cancelled, then stops accepting
// connections and gives requests in flight up to shutdownTimeout to finish, or cuts them (ErrCut).
func Serve(ctx context.Context, listener net.Listener, handler http.Handler, shutdownTimeout time.Duration) error {
	return serveWith(ctx, listener, handler, shutdownTimeout, DefaultTimeouts)
}

func serveWith(ctx context.Context, listener net.Listener, handler http.Handler, shutdownTimeout time.Duration, limits Timeouts) error {
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: limits.Header,
		ReadTimeout:       limits.Read,
		WriteTimeout:      limits.Write,
		IdleTimeout:       limits.Idle,
		MaxHeaderBytes:    MaxHeaderBytes,
	}

	served := make(chan error, 1)
	go func() { served <- srv.Serve(listener) }()

	select {
	case err := <-served:
		return fmt.Errorf("serve: %w", err) // the listener failed before any shutdown was requested
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		_ = srv.Close()
		if errors.Is(err, context.DeadlineExceeded) {
			err = ErrCut
		}
		return fmt.Errorf("graceful shutdown: %w", err)
	}
	if err := <-served; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("serve: %w", err)
	}
	return nil
}

// Check returns nil when url answers 200 within two and a half seconds (the checks of /readyz have
// two, Docker gives the probe three), and says why otherwise.
// It backs the container HEALTHCHECK. A redirect is a failure: a health endpoint answers itself.
func Check(ctx context.Context, url string) error {
	ctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	client := &http.Client{
		Transport:     &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: status %d, want 200", url, resp.StatusCode)
	}
	return nil
}
