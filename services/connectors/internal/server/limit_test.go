package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/conntest"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// Ten times what the class can do comes at once: it does as much as it can, every time, and the
// rest is refused without waiting for anything to end.
func TestAtOnceDoesWhatItCanAndRefusesTheRest(t *testing.T) {
	registry := obs.NewRegistry()
	var running, most atomic.Int32
	release := make(chan struct{})
	slow := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := running.Add(1)
		defer running.Add(-1)
		for {
			m := most.Load()
			if n <= m || most.CompareAndSwap(m, n) {
				break
			}
		}
		<-release
		w.WriteHeader(http.StatusNoContent)
	})
	mux := http.NewServeMux()
	mux.Handle("/v1/endpoints/test", NewLimiter(registry).AtOnce("tests", 4, slow))
	mux.Handle("/", New("connectors"))
	srv := httptest.NewServer(mux)
	defer srv.Close()
	// Before srv.Close, which waits for the requests: a failed check must not hang the test.
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()

	const sent = 40
	type answer struct {
		status int
		retry  string
		body   []byte
	}
	answers := make(chan answer, sent)
	var calls sync.WaitGroup
	for range sent {
		calls.Go(func() {
			resp, err := http.Post(srv.URL+"/v1/endpoints/test", "application/json", strings.NewReader("{}"))
			if err != nil {
				t.Error(err)
				answers <- answer{}
				return
			}
			defer func() { _ = resp.Body.Close() }()
			body, _ := io.ReadAll(resp.Body)
			answers <- answer{resp.StatusCode, resp.Header.Get("Retry-After"), body}
		})
	}
	// Nothing has ended yet.
	for range sent - 4 {
		a := <-answers
		seconds, err := strconv.Atoi(a.retry)
		if a.status != http.StatusServiceUnavailable || err != nil || seconds < 1 || seconds > retryAfterSpread {
			t.Fatalf("refusal = %d, Retry-After %q", a.status, a.retry)
		}
		var problem struct{ Code, Title string }
		if err := json.Unmarshal(a.body, &problem); err != nil || problem.Code != "OVERLOADED" || problem.Title != "Service Unavailable" {
			t.Fatalf("problem = %s (%v)", a.body, err)
		}
	}
	if err := Check(context.Background(), srv.URL+"/healthz"); err != nil {
		t.Fatalf("the health check during the flood: %v", err)
	}
	// The places are taken before they are counted: the gauge may be a moment late.
	if !waitFor(func() bool {
		return strings.Contains(registry.Render(), `libredi_http_places_taken{class="tests"} 4`)
	}) || !strings.Contains(registry.Render(), `libredi_http_requests_refused_total{class="tests",reason="full"} 36`) {
		t.Fatalf("metrics:\n%s", registry.Render())
	}
	unblock()
	calls.Wait()
	for range 4 {
		if a := <-answers; a.status != http.StatusNoContent {
			t.Fatalf("a request with a place got %d", a.status)
		}
	}
	if most.Load() != 4 {
		t.Fatalf("%d at once, want 4", most.Load())
	}
	// The places are free again.
	resp, err := http.Post(srv.URL+"/v1/endpoints/test", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("after the flood: %d", resp.StatusCode)
	}
}

// A handler that panics gives its place back: net/http recovers, as the test does here, and the
// service goes on.
func TestAtOnceGivesThePlaceOfAPanicBack(t *testing.T) {
	registry := obs.NewRegistry()
	handler := NewLimiter(registry).AtOnce("tests", 1, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/panic" {
			panic(http.ErrAbortHandler)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	func() {
		defer func() { _ = recover() }()
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/panic", nil))
	}()
	if got := registry.Render(); !strings.Contains(got, `libredi_http_places_taken{class="tests"} 0`) {
		t.Fatalf("metrics after the panic:\n%s", got)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
}

func TestAtOnceRefusesPlacesThatMakeNoSense(t *testing.T) {
	panics := func(f func()) (did bool) {
		defer func() { did = recover() != nil }()
		f()
		return false
	}
	limiter, next := NewLimiter(nil), http.NotFoundHandler()
	if !panics(func() { limiter.AtOnce("none", 0, next) }) {
		t.Error("no place at all was accepted")
	}
	limiter.AtOnce("tests", 1, next)
	if !panics(func() { limiter.AtOnce("tests", 1, next) }) {
		t.Error("a class was given places twice: their metrics would be mixed up")
	}
}

// serve runs handler behind Serve with the given limits, and returns its address.
func serve(t *testing.T, handler http.Handler, limits Timeouts) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = serveWith(ctx, listener, handler, time.Second, limits) }()
	t.Cleanup(func() { cancel(); <-done })
	return listener.Addr().String()
}

// talk sends text, then feeds more as long as the server lets it. It returns what the server
// answered once it has closed the connection, and how long that took.
func talk(t *testing.T, address, text string, feed func(net.Conn) error) (string, time.Duration) {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(time.Minute))
	started := time.Now()
	go func() {
		// The server may close before it has read everything: the answer says so.
		if _, err := io.WriteString(conn, text); err != nil || feed == nil {
			return
		}
		for feed(conn) == nil {
		}
	}()
	answer, err := io.ReadAll(bufio.NewReader(conn))
	if err, ok := err.(net.Error); ok && err.Timeout() {
		t.Fatalf("the server did not close the connection; it said %q", answer)
	}
	return string(answer), time.Since(started)
}

// Each limit is the only short one of its server: net/http falls back from one to another, and a
// limit that is not set would pass for the next.
func TestServeCutsOffSlowClients(t *testing.T) {
	const short, long = 500 * time.Millisecond, 30 * time.Second
	trickle := func(conn net.Conn) error {
		time.Sleep(20 * time.Millisecond)
		_, err := io.WriteString(conn, "x")
		return err
	}
	const get = "GET / HTTP/1.1\r\nHost: x\r\n\r\n"
	late := func(t *testing.T, took time.Duration) {
		t.Helper()
		if took >= long {
			t.Fatalf("cut off after %v: another limit did it", took)
		}
	}

	t.Run("its headers", func(t *testing.T) {
		var ran atomic.Bool
		address := serve(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { ran.Store(true) }),
			Timeouts{Header: short, Read: long, Write: long, Idle: long})
		_, took := talk(t, address, "GET / HTTP/1.1\r\nHost: x\r\nX-Slow: ", trickle)
		late(t, took)
		if ran.Load() {
			t.Fatal("the handler ran for a request without an end to its headers")
		}
	})
	t.Run("its body", func(t *testing.T) {
		read := make(chan error, 1)
		address := serve(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			_, err := io.ReadAll(r.Body)
			read <- err
		}), Timeouts{Header: long, Read: short, Write: long, Idle: long})
		_, took := talk(t, address, "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n", trickle)
		late(t, took)
		if err := <-read; err == nil {
			t.Fatal("the handler read a body that never ended")
		}
	})
	t.Run("its next request", func(t *testing.T) {
		address := serve(t, New("connectors"), Timeouts{Header: long, Read: long, Write: long, Idle: short})
		answer, took := talk(t, address, strings.Replace(get, "/ ", "/healthz ", 1), nil)
		late(t, took)
		if !strings.HasPrefix(answer, "HTTP/1.1 200") {
			t.Fatalf("answer = %q", answer)
		}
	})
	t.Run("an answer it is too late for", func(t *testing.T) {
		address := serve(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			time.Sleep(2 * short)
			_, _ = io.WriteString(w, "late")
		}), Timeouts{Header: long, Read: long, Write: short, Idle: long})
		answer, took := talk(t, address, get, nil)
		late(t, took)
		if answer != "" {
			t.Fatalf("answer = %q, want none past the time to write it", answer)
		}
	})
	t.Run("headers too large", func(t *testing.T) {
		address := serve(t, New("connectors"), DefaultTimeouts)
		large := strings.Repeat("x", 2*MaxHeaderBytes)
		answer, _ := talk(t, address, fmt.Sprintf("GET / HTTP/1.1\r\nHost: x\r\nX-Large: %s\r\n\r\n", large), nil)
		if !strings.HasPrefix(answer, "HTTP/1.1 431") {
			t.Fatalf("answer = %q", answer)
		}
	})
}

// A connection test whose request came as slowly as it may still has the time to answer.
func TestTheAnswerOfAConnectionTestHasTimeToLeave(t *testing.T) {
	if least := DefaultTimeouts.Read + conntest.DefaultTimeout; DefaultTimeouts.Write <= least {
		t.Fatalf("Write = %v, want more than %v", DefaultTimeouts.Write, least)
	}
}
