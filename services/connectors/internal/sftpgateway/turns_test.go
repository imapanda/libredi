package sftpgateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// A partner with many uploads does not hold back another's only one: the slots go round the users.
func TestTurnsGoRoundTheUsers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		turns := newTurns(1, 100, 1000)
		if err := turns.take(t.Context(), "busy", time.Minute); err != nil {
			t.Fatal(err)
		}
		var mu sync.Mutex
		var served []string
		line := func(user string, n int) {
			for i := range n {
				go func() {
					if err := turns.take(t.Context(), user, time.Minute); err != nil {
						t.Errorf("%s %d: %v", user, i, err)
						return
					}
					mu.Lock()
					served = append(served, user)
					mu.Unlock()
					turns.done()
				}()
			}
			synctest.Wait()
		}
		line("busy", 50)
		line("retail", 1)
		line("globex", 2)
		turns.done()
		synctest.Wait()
		if want := "[busy retail globex busy globex busy]"; fmt.Sprint(served[:6]) != want {
			t.Errorf("served %v first, want %s", served[:6], want)
		}
		if len(served) != 53 || turns.depth() != 0 || turns.free != 1 || len(turns.order) != 0 || len(turns.waiting) != 0 {
			t.Errorf("%d served, left: %+v", len(served), turns)
		}
	})
}

// The line has an end, for one user and for all: one more is refused at once.
func TestTurnsRefuseWhatIsTooMuch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		turns := newTurns(1, 3, 5)
		if err := turns.take(t.Context(), "a", time.Minute); err != nil {
			t.Fatal(err)
		}
		results := make(chan error, 20)
		for _, user := range []string{"a", "a", "a", "b", "b"} {
			go func() { results <- turns.take(t.Context(), user, time.Minute) }()
			synctest.Wait()
		}
		start := time.Now()
		for _, user := range []string{"a", "b", "c"} {
			if err := turns.take(t.Context(), user, time.Minute); !errors.Is(err, errCrowded) {
				t.Errorf("%s: %v, want errCrowded", user, err)
			}
		}
		if waited := time.Since(start); waited != 0 {
			t.Errorf("refused after %v, want at once", waited)
		}
		for range 5 {
			turns.done()
		}
		for range 5 {
			if err := <-results; err != nil {
				t.Error(err)
			}
		}
		turns.done()
		if turns.free != 1 {
			t.Errorf("%d slots free, want 1", turns.free)
		}
	})
}

// An upload that gives up, its caller gone or its wait over, leaves the line, and no slot is lost.
func TestTurnsOfThoseWhoGiveUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		turns := newTurns(1, 10, 10)
		if err := turns.take(t.Context(), "a", time.Minute); err != nil {
			t.Fatal(err)
		}
		gone, leave := context.WithCancel(t.Context())
		results := make(chan error, 2)
		go func() { results <- turns.take(gone, "b", time.Minute) }()
		synctest.Wait()
		leave()
		if err := <-results; !errors.Is(err, context.Canceled) {
			t.Errorf("the caller gone: %v", err)
		}
		start := time.Now()
		if err := turns.take(t.Context(), "b", 30*time.Second); !errors.Is(err, errNoTurn) || time.Since(start) != 30*time.Second {
			t.Errorf("after %v: %v", time.Since(start), err)
		}
		turns.done()
		if turns.free != 1 || turns.depth() != 0 || len(turns.order) != 0 {
			t.Errorf("left: %+v", turns)
		}
	})
}

// crowdedHook is a hook of one slot whose intake holds each upload until release is closed.
func crowdedHook(t *testing.T) (h *Hook, url string, entered chan string, release chan struct{}, outcomes func() map[Outcome]int) {
	t.Helper()
	entered, release = make(chan string, 1000), make(chan struct{})
	var mu sync.Mutex
	counts := map[Outcome]int{}
	h = &Hook{Username: "sftpgo", Password: []byte("s"), Archive: &archive.Memory{}, MaxConcurrent: 1,
		Answered: func(o Outcome) { mu.Lock(); counts[o]++; mu.Unlock() },
		Intake: intakeFunc(func(_ context.Context, u Upload) (string, error) {
			entered <- u.User
			<-release
			return "m", nil
		})}
	outcomes = func() map[Outcome]int { mu.Lock(); defer mu.Unlock(); return maps.Clone(counts) }
	return h, serve(t, h.ServeHTTP), entered, release, outcomes
}

// send posts one upload of user and returns the status of the answer.
func send(t *testing.T, url, user string, n int) int {
	body, contentType := formAt(t, user, fmt.Sprintf("/in/%d.edi", n), fmt.Sprint(1797048895164265382+n), fmt.Sprintf("UNB+%s+%d'", user, n))
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, url, body)
	if err != nil {
		t.Error(err)
		return 0
	}
	req.Header.Set("Content-Type", contentType)
	req.SetBasicAuth("sftpgo", "s")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Error(err)
		return 0
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}

// One partner with more uploads than may wait: those too many are answered at once, nothing of them
// archived, and the upload of another partner is the next one served.
func TestHookOfABusyPartnerServesTheOthers(t *testing.T) {
	h, url, entered, release, outcomes := crowdedHook(t)
	store := h.Archive.(*archive.Memory)
	var wg sync.WaitGroup
	wg.Go(func() { send(t, url, "busy", 0) })
	<-entered
	for n := range waitingPerUser {
		wg.Go(func() { send(t, url, "busy", n+1) })
	}
	eventually(t, "the line of the partner is full", func() bool { return h.turns.depth() == waitingPerUser })
	for n := range 20 {
		start := time.Now()
		if status := send(t, url, "busy", 1000+n); status != http.StatusServiceUnavailable || time.Since(start) > SlotWait/2 {
			t.Fatalf("one more: %d after %v, want 503 at once", status, time.Since(start))
		}
	}
	if store.Len() != 1 || outcomes()[OutcomeCrowded] != 20 {
		t.Errorf("%d files archived, outcomes %v", store.Len(), outcomes())
	}
	wg.Go(func() { send(t, url, "retail", 1) })
	eventually(t, "the other partner waits", func() bool { return h.turns.depth() == waitingPerUser+1 })
	close(release)
	if first, second := <-entered, <-entered; first != "busy" || second != "retail" {
		t.Errorf("served %s, then %s: want the first of each in turn", first, second)
	}
	wg.Wait()
	if got := outcomes(); got[OutcomeRecorded] != waitingPerUser+2 || h.turns.free != 1 {
		t.Errorf("outcomes %v, %d slots free", got, h.turns.free)
	}
}

// Every call that does not record its file leaves a trace: its outcome is counted, and its reason logged,
// each once a minute, without what the error quotes.
func TestHookSaysWhyAFileIsNotRecorded(t *testing.T) {
	var logs bytes.Buffer
	got := map[Outcome]int{}
	down := &quotedError{}
	h := &Hook{Username: "sftpgo", Password: []byte("s"), Archive: &archive.Memory{}, MaxSize: 10,
		Log:      slog.New(slog.NewJSONHandler(&logs, nil)),
		Answered: func(o Outcome) { got[o]++ },
		Intake:   intakeFunc(func(context.Context, Upload) (string, error) { return "", down })}
	call := func(password, path, content string) int {
		body, contentType := formAt(t, "retail", path, "1", content)
		return post(t, h, "sftpgo", password, body, contentType).Code
	}
	for range 3 {
		for _, c := range []struct {
			password, path, content string
			status                  int
		}{
			{"another", "/in/a.edi", "UNB", http.StatusUnauthorized},
			{"s", "/in/a.edi", "UNB", http.StatusServiceUnavailable},
			{"s", "/in/a.edi", "UNB+1234567890'", http.StatusRequestEntityTooLarge},
			{"s", "/in/a.tmp", "UNB", http.StatusUnprocessableEntity},
			{"s", "no path", "UNB", http.StatusBadRequest},
		} {
			if status := call(c.password, c.path, c.content); status != c.status {
				t.Errorf("%+v: %d", c, status)
			}
		}
	}
	want := map[Outcome]int{OutcomeDenied: 3, OutcomeFailed: 3, OutcomeRefused: 3, OutcomeSkipped: 3, OutcomeInvalid: 3}
	if !maps.Equal(got, want) {
		t.Errorf("outcomes %v, want %v", got, want)
	}
	for _, o := range []Outcome{OutcomeDenied, OutcomeFailed, OutcomeRefused, OutcomeInvalid} {
		if n := strings.Count(logs.String(), `"outcome":"`+string(o)+`"`); n != 1 {
			t.Errorf("%s is logged %d times, want once a minute", o, n)
		}
	}
	if strings.Contains(logs.String(), "partner's text") {
		t.Errorf("the log quotes the error:\n%s", logs.String())
	}
}

type quotedError struct{}

func (*quotedError) Error() string { return "the partner's text" }

// A request refused before its file, or cut in the middle of it, keeps no slot.
func TestHookGivesBackTheSlotOfWhatItRefuses(t *testing.T) {
	h := &Hook{Username: "sftpgo", Password: []byte("s"), Archive: &archive.Memory{}, MaxConcurrent: 1, MaxSize: 10,
		Intake: intakeFunc(func(context.Context, Upload) (string, error) { return "", errors.New("down") })}
	for name, c := range map[string]struct {
		path, content string
		cut, status   int
	}{
		"a temporary name":   {"/in/a.tmp", "UNB", 0, http.StatusUnprocessableEntity},
		"a file too large":   {"/in/a.edi", "UNB+1234567890'", 0, http.StatusRequestEntityTooLarge},
		"a body cut short":   {"/in/a.edi", "UNB+1'", 30, http.StatusBadRequest},
		"an intake not here": {"/in/a.edi", "UNB+1'", 0, http.StatusServiceUnavailable},
	} {
		body, contentType := formAt(t, "retail", c.path, "1", c.content)
		body.Truncate(body.Len() - c.cut)
		if w := post(t, h, "sftpgo", "s", body, contentType); w.Code != c.status {
			t.Errorf("%s: %d, want %d", name, w.Code, c.status)
		}
		if h.turns.free != 1 {
			t.Fatalf("%s: its slot is not free", name)
		}
	}
}

// Under load, with callers that give up at random moments: never more than the slots at once, and all
// of them free at the end.
func TestTurnsUnderLoad(t *testing.T) {
	const slots = 4
	turns := newTurns(slots, 1000, 5000)
	var mu sync.Mutex
	inside, most, served := 0, 0, 0
	var wg sync.WaitGroup
	for i := range 2000 {
		wg.Go(func() {
			// Half of them wait as long as it takes; the others go, their caller or their wait over.
			ctx, wait := t.Context(), time.Minute
			if i%2 == 1 {
				gone, cancel := context.WithTimeout(ctx, time.Duration(rand.IntN(2000))*time.Microsecond)
				defer cancel()
				ctx, wait = gone, time.Duration(rand.IntN(2000))*time.Microsecond
			}
			if err := turns.take(ctx, fmt.Sprint("user-", i%40), wait); err != nil {
				if i%2 == 0 {
					t.Errorf("one that waits got no turn: %v", err)
				}
				return
			}
			mu.Lock()
			inside++
			served++
			most = max(most, inside)
			mu.Unlock()
			time.Sleep(10 * time.Microsecond)
			mu.Lock()
			inside--
			mu.Unlock()
			turns.done()
		})
	}
	wg.Wait()
	if most > slots || turns.free != slots || turns.depth() != 0 || len(turns.waiting) != 0 || len(turns.order) != 0 {
		t.Errorf("%d at once; left: %+v", most, turns)
	}
	if served < 1000 {
		t.Errorf("%d served, want at least the 1,000 that wait", served)
	}
}
