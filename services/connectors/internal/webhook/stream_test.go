package webhook

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"sync/atomic"
	"testing"
)

// endless repeats an interchange segment, without holding more than it.
type endless struct {
	chunk []byte
	at    int
}

func (e *endless) Read(p []byte) (int, error) {
	n := 0
	for n < len(p) {
		c := copy(p[n:], e.chunk[e.at:])
		n += c
		e.at = (e.at + c) % len(e.chunk)
	}
	return n, nil
}

// A webhook of 40 MiB is signed and sent as it is read, twice through a retry. Sender and
// receiver together, TLS on both ends, allocate about 12 MiB for the 160 MiB that go through
// them; a body held whole would take 40 MiB at least.
func TestSendFromStreamsTheBody(t *testing.T) {
	const size = 40 << 20
	var attempts, verified atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt := attempts.Add(1)
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(r.Header.Get(HeaderTimestamp) + "."))
		n, err := io.Copy(mac, r.Body)
		if err != nil || n != size || r.ContentLength != size {
			t.Errorf("received %d bytes (Content-Length %d): %v", n, r.ContentLength, err)
		}
		if hmac.Equal([]byte(r.Header.Get(HeaderSignature)), []byte("sha256="+hex.EncodeToString(mac.Sum(nil)))) {
			verified.Add(1)
		}
		if attempt == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()
	s := newSender(t, srv)
	open := func() (io.ReadCloser, error) {
		return io.NopCloser(io.LimitReader(&endless{chunk: bytes.Repeat([]byte("QTY+21:48'"), 3000)}, size)), nil
	}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	res, err := s.SendFrom(t.Context(), "msg-1", "application/edifact", open)
	runtime.ReadMemStats(&after)
	if err != nil || res.Attempts != 2 || verified.Load() != 2 {
		t.Fatalf("result %+v, %v; %d signatures verified", res, err, verified.Load())
	}
	if alloc := after.TotalAlloc - before.TotalAlloc; alloc > 20<<20 {
		t.Fatalf("sending %d MiB twice allocated %d MiB: the body is held, not streamed", size>>20, alloc>>20)
	}
}

// signFrom signs what Sign signs.
func TestSignFromIsSign(t *testing.T) {
	body := []byte("UNB+UNOA:3+SENDER+RECEIVER'")
	got, size, err := signFrom(key, 1765494000, func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(body)), nil
	})
	if err != nil || size != int64(len(body)) || got != Sign(key, 1765494000, body) {
		t.Fatalf("signFrom %q (%d bytes, %v), Sign %q", got, size, err, Sign(key, 1765494000, body))
	}
}

// An empty file goes out as an empty body, signed like any other.
func TestSendFromSendsAnEmptyBody(t *testing.T) {
	var got atomic.Int64
	got.Store(-1)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		if r.ContentLength == 0 && len(r.TransferEncoding) == 0 &&
			r.Header.Get(HeaderSignature) == Sign(key, mustInt(t, r.Header.Get(HeaderTimestamp)), nil) {
			got.Store(n)
		}
	}))
	defer srv.Close()
	open := func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(nil)), nil }
	if _, err := newSender(t, srv).SendFrom(t.Context(), "msg-1", "application/edifact", open); err != nil || got.Load() != 0 {
		t.Fatalf("%v; the receiver got %d bytes (-1: not a signed empty body)", err, got.Load())
	}
}

func mustInt(t *testing.T, s string) int64 {
	t.Helper()
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return n
}
