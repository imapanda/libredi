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
	if got := registry.Render(); !strings.Contains(got, `libredi_http_places_taken{class="tests"} 4`) ||
		!strings.Contains(got, `libredi_http_requests_refused_total{class="tests",reason="full"} 36`) {
		t.Fatalf("metrics:\n%s", got)
	}
	close(release)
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

// A handler that panics gives its place back: net/http recovers, and the service goes on.
func TestAtOnceGivesThePlaceOfAPanicBack(t *testing.T) {
	handler := NewLimiter(nil).AtOnce("tests", 1, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/panic" {
			panic(http.ErrAbortHandler)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	func() {
		defer func() { _ = recover() }()
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/panic", nil))
	}()
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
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

// talk sends text, then feeds more as long as the server lets it, and returns what it answered
// once it has closed the connection.
func talk(t *testing.T, address, text string, feed func(net.Conn) error) string {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	if _, err := io.WriteString(conn, text); err != nil {
		t.Fatal(err)
	}
	if feed != nil {
		go func() {
			for feed(conn) == nil {
			}
		}()
	}
	answer, err := io.ReadAll(bufio.NewReader(conn))
	if err, ok := err.(net.Error); ok && err.Timeout() {
		t.Fatalf("the server did not close the connection; it said %q", answer)
	}
	return string(answer)
}

func TestServeCutsOffSlowClients(t *testing.T) {
	short := Timeouts{Header: 200 * time.Millisecond, Read: 400 * time.Millisecond, Write: 2 * time.Second, Idle: 200 * time.Millisecond}
	read := make(chan error, 1)
	address := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		read <- err
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
		}
	}), short)
	trickle := func(conn net.Conn) error {
		time.Sleep(20 * time.Millisecond)
		_, err := io.WriteString(conn, "x")
		return err
	}

	t.Run("its headers", func(t *testing.T) {
		_ = talk(t, address, "GET / HTTP/1.1\r\nHost: x\r\nX-Slow: ", trickle)
		select {
		case <-read:
			t.Fatal("the handler ran for a request without an end to its headers")
		default:
		}
	})
	t.Run("its body", func(t *testing.T) {
		_ = talk(t, address, "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n", trickle)
		if err := <-read; err == nil {
			t.Fatal("the handler read a body that never ended")
		}
	})
	t.Run("its next request", func(t *testing.T) {
		if got := talk(t, address, "GET / HTTP/1.1\r\nHost: x\r\n\r\n", nil); !strings.HasPrefix(got, "HTTP/1.1 200") {
			t.Fatalf("answer = %q", got)
		}
		<-read
	})
	t.Run("headers too large", func(t *testing.T) {
		large := strings.Repeat("x", 2*MaxHeaderBytes)
		got := talk(t, address, fmt.Sprintf("GET / HTTP/1.1\r\nHost: x\r\nX-Large: %s\r\n\r\n", large), nil)
		if !strings.HasPrefix(got, "HTTP/1.1 431") {
			t.Fatalf("answer = %q", got)
		}
	})
}

func TestTheTimesOfTheServer(t *testing.T) {
	// Above the 9 s of a connection test (conntest.Tester), whose answer must leave in time.
	want := Timeouts{Header: 5 * time.Second, Read: 10 * time.Second, Write: 10 * time.Second, Idle: 30 * time.Second}
	if DefaultTimeouts != want {
		t.Fatalf("DefaultTimeouts = %+v", DefaultTimeouts)
	}
}
