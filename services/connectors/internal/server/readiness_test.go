package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFrontFromTheStartToTheEndOfTheService(t *testing.T) {
	front := NewFront("connectors", slog.New(slog.NewTextHandler(io.Discard, nil)))
	ask := func(path string) (int, map[string]any) {
		t.Helper()
		rec := httptest.NewRecorder()
		front.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: %q: %v", path, rec.Body, err)
		}
		return rec.Code, body
	}
	want := func(path string, status int, field, value string) map[string]any {
		t.Helper()
		got, body := ask(path)
		if got != status || body[field] != value {
			t.Fatalf("%s = %d %v, want %d with %s %q", path, got, body, status, field, value)
		}
		return body
	}

	// It starts: alive, and nothing else.
	want("/healthz", 200, "status", "ok")
	want("/readyz", 503, "status", "not_ready")
	want("/v1/endpoints/test", 503, "code", "STARTING")

	var down atomic.Bool
	front.Open(New("connectors"), map[string]func(context.Context) error{"database": func(context.Context) error {
		if down.Load() {
			return errors.New("refused")
		}
		return nil
	}})
	body := want("/readyz", 200, "status", "ready")
	if checks := body["checks"].(map[string]any); checks["database"] != "ok" || body["service"] != "connectors" {
		t.Fatalf("readiness = %v", body)
	}
	want("/nope", 404, "title", "Not Found") // it is open

	down.Store(true)
	front.last = time.Time{} // as if a second had passed
	body = want("/readyz", 503, "status", "not_ready")
	if checks := body["checks"].(map[string]any); checks["database"] != "failed" {
		t.Fatalf("readiness = %v", body)
	}
	down.Store(false)
	front.last = time.Time{}
	want("/readyz", 200, "status", "ready")

	// It stops: alive still, no longer ready, and new requests go elsewhere.
	front.Stop()
	want("/healthz", 200, "status", "ok")
	want("/readyz", 503, "status", "not_ready")
	want("/v1/endpoints/test", 503, "code", "SHUTTING_DOWN")
}

func TestTheChecksRunOnceForTheCallersThatAskTogether(t *testing.T) {
	front := NewFront("connectors", slog.New(slog.NewTextHandler(io.Discard, nil)))
	var runs atomic.Int32
	front.Open(New("connectors"), map[string]func(context.Context) error{"database": func(context.Context) error {
		runs.Add(1)
		return nil
	}})
	var callers sync.WaitGroup
	for range 50 {
		callers.Go(func() {
			rec := httptest.NewRecorder()
			front.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
			if rec.Code != http.StatusOK {
				t.Errorf("readyz = %d", rec.Code)
			}
		})
	}
	callers.Wait()
	// Once a second at most: twice if the callers straddle one on a slow machine.
	if n := runs.Load(); n > 2 {
		t.Fatalf("the checks ran %d times for 50 callers", n)
	}
}
