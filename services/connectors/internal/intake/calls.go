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

// attemptsKey is where a caller finds, in its context, how many times its call was made (*int).
type attemptsKey struct{}

func (c *calls) Do(req *http.Request) (*http.Response, error) {
	caller := req.Context()
	// The answer is read whole in here: nothing needs the context once it is given.
	ctx, cancel := context.WithTimeout(caller, c.timeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	req = req.WithContext(ctx)
	made, _ := caller.Value(attemptsKey{}).(*int)

	var resp *http.Response
	var failure error
	for attempt := 1; ; attempt++ {
		end, err := c.circuit.Begin()
		if err != nil {
			if attempt > 1 {
				return resp, failure // it opened on this call's own failure, which says more
			}
			return nil, err
		}
		var code string
		resp, code, failure = c.once(req)
		end(verdict(caller, resp, code, failure))
		if made != nil {
			*made = attempt
		}
		if attempt >= c.policy.MaxAttempts || ctx.Err() != nil || !again(resp, code, failure) {
			return resp, failure
		}
		wait := retry.Backoff(c.policy, attempt)
		if resp != nil {
			asked := retryAfter(resp.Header.Get("Retry-After"), c.now())
			if asked > c.policy.Max {
				return resp, nil
			}
			wait += asked
		}
		next, err := rewound(req)
		if err != nil || time.Until(deadline) <= wait || c.sleep(ctx, wait) != nil {
			return resp, failure // it says more than the end of the time
		}
		req = next
	}
}

// once sends the request and reads the answer, no more than maxAnswer bytes of it, with the stable
// code of the problem when it is one.
func (c *calls) once(req *http.Request) (*http.Response, string, error) {
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, "", err
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer))
	_ = resp.Body.Close()
	if err != nil && resp.StatusCode < http.StatusBadRequest {
		return nil, "", err // cut in the middle: what it said is not known
	}
	resp.Body = io.NopCloser(bytes.NewReader(body))
	return resp, problemCode(resp.StatusCode, body), nil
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

// problemCode is the code of a problem document (Problem.code of the contract), "" when the answer
// is not one or has none.
func problemCode(status int, body []byte) string {
	if status < http.StatusBadRequest {
		return ""
	}
	var problem struct {
		Code string `json:"code"`
	}
	if json.Unmarshal(body, &problem) != nil || !isCode(problem.Code) {
		return ""
	}
	return problem.Code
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

// codeRouteTimeout is the api that gave up on a request: the work may still go on.
const codeRouteTimeout = "ROUTE_TIMEOUT"

func again(resp *http.Response, code string, err error) bool {
	if err != nil {
		return !timedOut(err)
	}
	switch resp.StatusCode {
	case http.StatusTooManyRequests:
		return resp.Header.Get("Retry-After") != "" // else nobody knows when
	case http.StatusBadGateway:
		return true
	case http.StatusServiceUnavailable:
		return code != codeRouteTimeout
	}
	return false
}

func timedOut(err error) bool {
	var t interface{ Timeout() bool }
	return errors.As(err, &t) && t.Timeout()
}

// verdict is what a call says of the api. What one file can cause by itself is an answer: it must
// not stop the files of the other sources.
func verdict(caller context.Context, resp *http.Response, code string, err error) circuit.Verdict {
	if err != nil {
		if errors.Is(caller.Err(), context.Canceled) {
			return circuit.Unknown // its caller gave up, as the service stops
		}
		return circuit.Failure // also when the time of its caller is over: it got no answer
	}
	switch code {
	case "OVERLOADED", "PARTNER_BUSY", codeRouteTimeout:
		return circuit.Answer
	case "SHUTTING_DOWN", "INTERRUPTED":
		return circuit.Unknown // one replica: another answers the next call
	}
	switch resp.StatusCode {
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return circuit.Failure
	}
	return circuit.Answer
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
