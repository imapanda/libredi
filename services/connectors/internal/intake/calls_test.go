package intake

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/circuit"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// answer is what the api of a test does with one call.
type answer struct {
	status     int // 0 cuts the connection
	code       string
	retryAfter int // seconds
}

// script is an api that gives its answers in order, then records.
type script struct {
	mu      sync.Mutex // each call may come on a connection of its own
	answers []answer
	known   bool // the file has its message already: 200
	bodies  []string
}

func (s *script) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bodies = append(s.bodies, string(body))
	if len(s.answers) == 0 {
		status := http.StatusCreated
		if s.known {
			status = http.StatusOK
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"id":"m"}`)
		return
	}
	a := s.answers[0]
	s.answers = s.answers[1:]
	if a.status == 0 {
		panic(http.ErrAbortHandler)
	}
	if a.retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(a.retryAfter))
	}
	w.WriteHeader(a.status)
	_, _ = io.WriteString(w, `{"type":"about:blank","title":"No","status":`+strconv.Itoa(a.status)+`,"code":"`+a.code+`"}`)
}

// got is what the api got so far.
func (s *script) got() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.bodies)
}

// record sends one file to an api that answers so, and returns what came of it, the waits and the
// bodies the api got.
func record(t *testing.T, answers ...answer) (Recorded, error, []time.Duration, []string) {
	t.Helper()
	fake := &script{answers: answers}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	var waits []time.Duration
	recorded, err := newClient(t, srv.URL, func(o *Options) {
		o.HTTPClient = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 10 * time.Second}
		o.Sleep = func(ctx context.Context, d time.Duration) error { waits = append(waits, d); return ctx.Err() }
	}).Record(t.Context(), File{Ref: ref, Size: 1, IdempotencyKey: "k-1"})
	return recorded, err, waits, fake.got()
}

func TestACallIsMadeAgainWithTheSameKey(t *testing.T) {
	for name, a := range map[string]answer{
		"a connection cut":     {},
		"no replica":           {status: 502},
		"a replica that stops": {status: 503, code: "INTERRUPTED"},
		"a full replica":       {status: 503, code: "OVERLOADED", retryAfter: 2},
		"too many requests":    {status: 429, code: "RATE_LIMITED", retryAfter: 1},
	} {
		recorded, err, waits, bodies := record(t, a, a)
		if err != nil || recorded.MessageID != "m" {
			t.Errorf("%s: got %+v, %v", name, recorded, err)
		}
		if len(bodies) != 3 || bodies[0] == "" || bodies[1] != bodies[0] || bodies[2] != bodies[0] {
			t.Errorf("%s: the api got %q", name, bodies)
		}
		if recorded.Earlier {
			t.Errorf("%s: taken for a file recorded before", name)
		}
		asked := time.Duration(a.retryAfter) * time.Second
		for i, most := range []time.Duration{250 * time.Millisecond, 500 * time.Millisecond} {
			if len(waits) != 2 {
				t.Errorf("%s: waits %v, want two", name, waits)
				break
			}
			if waits[i] < asked || waits[i] > asked+most {
				t.Errorf("%s: wait %d of %v, want from %v to %v", name, i+1, waits[i], asked, asked+most)
			}
		}
	}
}

func TestACallIsMadeOnceWhenAgainCannotHelp(t *testing.T) {
	for name, a := range map[string]answer{
		"a refusal of the file":      {status: 413, code: "FILE_TOO_LARGE"},
		"a token refused":            {status: 401, code: "UNAUTHORIZED"},
		"an error of the api":        {status: 500, code: "INTERNAL_ERROR"},
		"a route that took too long": {status: 503, code: "ROUTE_TIMEOUT", retryAfter: 1},
		"a proxy that waited enough": {status: 504},
		"a quota until tomorrow":     {status: 429, code: "PARTNER_DAILY_FILES_REACHED", retryAfter: 3600},
		"a limit that says no time":  {status: 429},
	} {
		_, err, waits, bodies := record(t, a)
		var refused *StatusError
		if !errors.As(err, &refused) || refused.StatusCode != a.status || refused.Problem != a.code ||
			refused.RetryAfter != time.Duration(a.retryAfter)*time.Second {
			t.Errorf("%s: got %+v", name, err)
		}
		if len(bodies) != 1 || len(waits) != 0 {
			t.Errorf("%s: %d calls, waits %v", name, len(bodies), waits)
		}
	}
}

func TestTheLastFailureIsTold(t *testing.T) {
	_, err, waits, bodies := record(t, answer{}, answer{status: 502}, answer{status: 503, code: "DATABASE_UNAVAILABLE", retryAfter: 5})
	if err == nil || err.Error() != "intake answered 503 (DATABASE_UNAVAILABLE)" || len(bodies) != 3 || len(waits) != 2 {
		t.Errorf("got %v after %d calls and %v", err, len(bodies), waits)
	}
	if after, ok := retry.AfterOf(Classify(err)); !ok || after != 5*time.Second {
		t.Errorf("the source waits %v, %v", after, ok)
	}
}

// A call that ran out of time is not made again: the api may still be at it.
func TestATimeoutIsNotMadeAgain(t *testing.T) {
	var calls atomic.Int32
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		<-done
	}))
	defer srv.Close()
	defer close(done)
	_, err := newClient(t, srv.URL, func(o *Options) { o.HTTPClient = &http.Client{Timeout: 50 * time.Millisecond} }).
		Record(t.Context(), File{Ref: ref, Size: 1})
	if !timedOut(err) || calls.Load() != 1 {
		t.Errorf("got %v after %d calls", err, calls.Load())
	}
}

// A call has one time limit, whatever the times it is made: the SFTP gateway's hook counts on it.
func TestTheTimeOfACallIsForAllItsTimes(t *testing.T) {
	fake := &script{answers: []answer{{status: 503, code: "OVERLOADED", retryAfter: 2}}}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	slept := false
	_, err := newClient(t, srv.URL, func(o *Options) {
		o.Timeout = 2 * time.Second
		o.Sleep = func(context.Context, time.Duration) error { slept = true; return nil }
	}).Record(t.Context(), File{Ref: ref, Size: 1})
	var refused *StatusError
	if !errors.As(err, &refused) || refused.Problem != "OVERLOADED" || refused.RetryAfter != 2*time.Second {
		t.Errorf("got %v", err)
	}
	if len(fake.got()) != 1 || slept {
		t.Errorf("%d calls, waited %v: the time of the call would have been over", len(fake.got()), slept)
	}
}

// Once the api has failed often enough, it is left alone: the files wait at their source, and the
// source is told for how long.
func TestAnAPIThatKeepsFailingIsLeftAlone(t *testing.T) {
	fake := &script{answers: slices.Repeat([]answer{{status: 502}}, 6)}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	now := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	client := newClient(t, srv.URL, func(o *Options) {
		o.Circuit = circuit.New(circuit.Options{Dependency: "api", Failures: 4, Now: func() time.Time { return now }})
	})
	file := File{Ref: ref, Size: 1, IdempotencyKey: "k-1"}
	for range 2 {
		// The second opens it, and still tells what the api answered.
		if _, err := client.Record(t.Context(), file); err == nil || err.Error() != "intake answered 502" {
			t.Fatalf("got %v", err)
		}
	}
	if n := len(fake.got()); n != 4 {
		t.Errorf("%d calls, want the four that opened the circuit", n)
	}
	_, err := client.Record(t.Context(), file)
	var open *circuit.OpenError
	after, later := retry.AfterOf(Classify(err))
	if !errors.As(err, &open) || !later || after != circuit.DefaultOpenFor || retry.IsPermanent(Classify(err)) {
		t.Fatalf("got %v, later %v after %v", err, later, after)
	}
	fake.mu.Lock()
	fake.answers = nil
	fake.mu.Unlock()
	now = now.Add(after)
	if recorded, err := client.Record(t.Context(), file); err != nil || recorded.MessageID != "m" {
		t.Errorf("the api is back, and the file gave %+v, %v", recorded, err)
	}
}

// What one file can cause by itself must not stop the files of the others.
func TestTheVerdictOfACall(t *testing.T) {
	stopped, stop := context.WithCancel(t.Context())
	stop()
	late, end := context.WithTimeout(t.Context(), 0)
	defer end()
	const problem = `{"type":"about:blank","title":"No","status":503,"code":"%s"}`
	for name, c := range map[string]struct {
		ctx    context.Context
		status int
		body   string
		err    error
		want   circuit.Verdict
	}{
		"recorded":                   {t.Context(), 201, `{"id":"m"}`, nil, circuit.Answer},
		"a refusal":                  {t.Context(), 422, fmt.Sprintf(problem, ""), nil, circuit.Answer},
		"an error of the api":        {t.Context(), 500, fmt.Sprintf(problem, ""), nil, circuit.Answer},
		"full":                       {t.Context(), 503, fmt.Sprintf(problem, "OVERLOADED"), nil, circuit.Answer},
		"a route out of time":        {t.Context(), 503, fmt.Sprintf(problem, "ROUTE_TIMEOUT"), nil, circuit.Answer},
		"busy, in words only":        {t.Context(), 503, fmt.Sprintf(problem, ""), nil, circuit.Answer},
		"a replica that stops":       {t.Context(), 503, fmt.Sprintf(problem, "SHUTTING_DOWN"), nil, circuit.Unknown},
		"no replica":                 {t.Context(), 502, "", nil, circuit.Failure},
		"no replica, says the proxy": {t.Context(), 503, "<html>", nil, circuit.Failure},
		"no database":                {t.Context(), 503, fmt.Sprintf(problem, "DATABASE_UNAVAILABLE"), nil, circuit.Failure},
		"no connection":              {t.Context(), 0, "", io.ErrUnexpectedEOF, circuit.Failure},
		"a caller that gave up":      {stopped, 0, "", context.Canceled, circuit.Unknown},
		"no answer in its time":      {late, 0, "", context.DeadlineExceeded, circuit.Failure},
	} {
		o := outcome{err: c.err}
		if c.status != 0 {
			o.resp = &http.Response{StatusCode: c.status}
			o.code, o.problem = problemOf(c.status, []byte(c.body))
		}
		if got := o.verdict(c.ctx); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
	for body, want := range map[string]string{
		`{"title":"No","code":"OVERLOADED"}`: "OVERLOADED", `{"title":"No","code":"two words"}`: "",
		`{"title":"No","code":7}`: "", `{"code":"OVERLOADED"}`: "", `<html>`: "", ``: "",
		`{"title":"No","code":"` + strings.Repeat("A", 65) + `"}`: "",
	} {
		if got, _ := problemOf(503, []byte(body)); got != want {
			t.Errorf("code of %s: %q, want %q", body, got, want)
		}
	}
}

// A file that had its message before is told so, when the calls before this one were refused with
// nothing done; not when one of them may have recorded it.
func TestAFileRecordedBeforeIsKnownAsSuch(t *testing.T) {
	for name, c := range map[string]struct {
		first   answer
		earlier bool
	}{
		"refused, nothing done": {answer{status: 503, code: "OVERLOADED", retryAfter: 1}, true},
		"its answer lost":       {answer{}, false},
		"no replica":            {answer{status: 502}, false},
	} {
		fake := &script{answers: []answer{c.first}, known: true}
		srv := httptest.NewServer(fake)
		recorded, err := newClient(t, srv.URL, func(o *Options) {
			o.HTTPClient = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
		}).Record(t.Context(), File{Ref: ref, Size: 1, IdempotencyKey: "k-1"})
		srv.Close()
		if err != nil || recorded.Earlier != c.earlier {
			t.Errorf("%s: got %+v, %v, want earlier %v", name, recorded, err, c.earlier)
		}
	}
}
