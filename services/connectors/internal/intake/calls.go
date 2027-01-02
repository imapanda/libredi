package intake

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/circuit"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// DefaultTimeout is how long a call to the api may take in all, whatever the times it is made and the
// waits between them: the SFTP gateway's hook must answer before SFTPGo gives up (HookTimeout).
const DefaultTimeout = 60 * time.Second

// DefaultRetry is how often a call to the api is made in all, and how long it waits between two, on
// top of what the api asks for (Max at most, too): enough for a replica that restarts or is full for
// a moment. A longer outage is for the next pass of the source.
var DefaultRetry = retry.Policy{MaxAttempts: 3, Initial: 250 * time.Millisecond, Max: 5 * time.Second}

// calls makes the calls of the client, with the rules of packages/api-client/src/retry.ts. Every one
// of them can be made again: a file is recorded once per idempotency key, and the other is a read.
//
// A call is made again when its connection failed, when a proxy found no replica (502), and after a
// 503 or a 429 that says when, no sooner than the api asks (Retry-After); when it asks for more than
// the longest wait, or than the time left, the caller is told. One that ran out of time is not: what
// it asked for may still be running.
type calls struct {
	client  *http.Client
	timeout time.Duration // of a call, all its times together
	policy  retry.Policy
	circuit *circuit.Circuit
	now     func() time.Time
	sleep   func(ctx context.Context, d time.Duration) error
}

// doubtKey is where a caller finds, in its context, whether an earlier time of its call may have done
// what it asked for, its answer lost (*bool).
type doubtKey struct{}

// outcome is how a call ended, once.
type outcome struct {
	resp *http.Response // nil when there is none
	err  error
	// problem: the answer is a problem document, so the api itself refused; code is its stable code
	// (Problem.code of the contract), "" when it has none.
	problem bool
	code    string
}

func (c *calls) Do(req *http.Request) (*http.Response, error) {
	caller := req.Context()
	// The answer is read whole in here: nothing needs the context once it is given.
	ctx, cancel := context.WithTimeout(caller, c.timeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	req = req.WithContext(ctx)
	doubt, _ := caller.Value(doubtKey{}).(*bool)

	var last outcome
	for attempt := 1; ; attempt++ {
		end, err := c.circuit.Begin()
		if err != nil {
			if attempt > 1 {
				return last.resp, last.err // it opened on this call's own failure, which says more
			}
			return nil, err
		}
		last = c.once(req)
		end(last.verdict(caller))
		if attempt >= c.policy.MaxAttempts || ctx.Err() != nil || !last.again() {
			return last.resp, last.err
		}
		wait := retry.Backoff(c.policy, attempt)
		if last.resp != nil {
			asked := retry.AfterHeader(last.resp.Header.Get("Retry-After"), c.now())
			if asked > c.policy.Max {
				return last.resp, nil
			}
			wait += asked
		}
		next, err := rewound(req)
		if err != nil || time.Until(deadline) <= wait || c.sleep(ctx, wait) != nil {
			return last.resp, last.err // it says more than the end of the time
		}
		if doubt != nil && !last.nothingDone() {
			*doubt = true
		}
		req = next
	}
}

// once sends the request and reads the answer, no more than maxAnswer bytes of it.
func (c *calls) once(req *http.Request) outcome {
	resp, err := c.client.Do(req)
	if err != nil {
		return outcome{err: err}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer))
	_ = resp.Body.Close()
	if err != nil && resp.StatusCode < http.StatusBadRequest {
		return outcome{err: err} // cut in the middle: what it said is not known
	}
	resp.Body = io.NopCloser(bytes.NewReader(body))
	code, problem := problemOf(resp.StatusCode, body)
	return outcome{resp: resp, problem: problem, code: code}
}

// rewound is the request with its body from the start.
func rewound(req *http.Request) (*http.Request, error) {
	next := req.Clone(req.Context())
	if req.Body == nil || req.Body == http.NoBody {
		return next, nil
	}
	if req.GetBody == nil {
		return nil, errors.New("intake: a body that cannot be sent again")
	}
	body, err := req.GetBody()
	if err != nil {
		return nil, err
	}
	next.Body = body
	return next, nil
}

// problemOf reports whether an answer is a problem document, and its code when it has one.
func problemOf(status int, body []byte) (code string, ok bool) {
	if status < http.StatusBadRequest {
		return "", false
	}
	var problem struct {
		Title string `json:"title"`
		Code  any    `json:"code"`
	}
	if json.Unmarshal(body, &problem) != nil || problem.Title == "" {
		return "", false
	}
	if code, _ := problem.Code.(string); isCode(code) {
		return code, true
	}
	return "", true
}

// isCode reports whether s has the form of the codes of the contract: it goes to the logs.
func isCode(s string) bool {
	if s == "" || len(s) > 64 {
		return false
	}
	for _, r := range s {
		if (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' {
			return false
		}
	}
	return true
}

// again reports whether the call is worth making once more.
func (o outcome) again() bool {
	if o.err != nil {
		return !timedOut(o.err)
	}
	switch o.resp.StatusCode {
	case http.StatusTooManyRequests:
		return o.resp.Header.Get("Retry-After") != "" // else nobody knows when
	case http.StatusBadGateway:
		return true
	case http.StatusServiceUnavailable:
		return o.code != "ROUTE_TIMEOUT" // the api gave up on it: the work may still go on
	}
	return false
}

// nothingDone reports whether the api refused before it did anything.
func (o outcome) nothingDone() bool {
	if o.err != nil {
		return false
	}
	return o.resp.StatusCode == http.StatusTooManyRequests ||
		o.code == "OVERLOADED" || o.code == "SHUTTING_DOWN" || o.code == "PARTNER_BUSY"
}

// verdict is what the call says of the api. Only what says that nobody is answered is a failure: no
// answer, a proxy that finds no replica, a database that is down. What one file can cause is an
// answer: it must not stop the files of the other sources.
func (o outcome) verdict(caller context.Context) circuit.Verdict {
	if o.err != nil {
		if errors.Is(caller.Err(), context.Canceled) {
			return circuit.Unknown // its caller gave up, as the service stops
		}
		return circuit.Failure // also when the time of its caller is over: it got no answer
	}
	switch o.code {
	case "DATABASE_UNAVAILABLE":
		return circuit.Failure
	case "SHUTTING_DOWN", "INTERRUPTED":
		return circuit.Unknown // one replica: another answers the next call
	}
	switch o.resp.StatusCode {
	case http.StatusBadGateway, http.StatusGatewayTimeout:
		return circuit.Failure
	case http.StatusServiceUnavailable:
		if !o.problem {
			return circuit.Failure
		}
	}
	return circuit.Answer
}

func timedOut(err error) bool {
	var t interface{ Timeout() bool }
	return errors.As(err, &t) && t.Timeout()
}

// pause waits for d, or until ctx is done.
func pause(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
