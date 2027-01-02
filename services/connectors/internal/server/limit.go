package server

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"strconv"
	"sync"

	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// retryAfterSpread is the longest wait, in seconds, a refused caller is asked for: from 1 to
// this, at random, so that the callers refused together do not all come back together.
const retryAfterSpread = 5

// overloaded is the code of the contract's problems (api.yaml, Problem.code) for a request
// refused because the service does as much as it can: nothing was done.
const overloaded = "OVERLOADED"

// Limiter gives each class of requests a number of places. One serves every class of the
// service. The metrics have the names and labels of @libredi/service-kit
// (packages/service-kit/src/admission.ts), so the dashboards and the alerts add the services up;
// here nothing waits for a place, and the only reason of a refusal is "full".
type Limiter struct {
	places, taken, refused *obs.Metric // nil without a registry

	mu      sync.Mutex
	classes map[string]struct{}
}

// NewLimiter returns a Limiter that counts in r; nil counts nothing.
func NewLimiter(r *obs.Registry) *Limiter {
	if r == nil {
		return &Limiter{}
	}
	return &Limiter{
		places:  r.Gauge("libredi_http_places", "Requests of a class that this replica handles at once, at most.", "class"),
		taken:   r.Gauge("libredi_http_places_taken", "Requests of a class that have a place.", "class"),
		refused: r.Counter("libredi_http_requests_refused_total", "Requests refused for lack of a place, by class and reason (full, waited or closing).", "class", "reason"),
	}
}

// AtOnce lets next handle at most places requests of the class at the same time. One more is
// answered 503 at once, with Retry-After and the code OVERLOADED, before its body is read or its
// secret compared: a caller with a time limit of its own is better told than kept waiting. A
// caller without the secret holds a place only until its 401, which reads no body. AtOnce panics
// when places is not positive or the class has its places already, which only code can ask for.
func (l *Limiter) AtOnce(class string, places int, next http.Handler) http.Handler {
	if places < 1 {
		panic(fmt.Sprintf("server: %d places for %s", places, class))
	}
	l.claim(class)
	if l.places != nil {
		l.places.Set(float64(places), class)
		l.taken.Set(0, class)
		l.refused.Add(0, class, "full")
	}
	slots := make(chan struct{}, places)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case slots <- struct{}{}:
		default:
			if l.refused != nil {
				l.refused.Inc(class, "full")
			}
			refuse(w)
			return
		}
		if l.taken != nil {
			l.taken.Add(1, class)
		}
		defer func() {
			// Counted before it is given back, so that the gauge never says more than there are.
			if l.taken != nil {
				l.taken.Add(-1, class)
			}
			<-slots
		}()
		next.ServeHTTP(w, r)
	})
}

func (l *Limiter) claim(class string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, twice := l.classes[class]; twice {
		panic("server: the class " + class + " has its places already")
	}
	if l.classes == nil {
		l.classes = map[string]struct{}{}
	}
	l.classes[class] = struct{}{}
}

func refuse(w http.ResponseWriter) {
	refuseWith(w, overloaded, "This replica has as many requests as it can handle. Nothing was done: retry in a moment.")
}

// refuseWith answers 503 with a code of the contract, before anything was done.
func refuseWith(w http.ResponseWriter, code, detail string) {
	seconds := 1 + rand.IntN(retryAfterSpread)
	body, err := json.Marshal(api.Problem{Type: "about:blank", Title: http.StatusText(http.StatusServiceUnavailable),
		Status: http.StatusServiceUnavailable, Code: &code, Detail: &detail})
	if err != nil {
		panic(err) // strings and a number always marshal
	}
	h := w.Header()
	h.Set("Content-Type", "application/problem+json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set("Retry-After", strconv.Itoa(seconds))
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = w.Write(body)
}
