package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"runtime"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// unsteady is a queue whose every operation fails now and then, before or after it did its work: the
// answer of a database that is lost on the way back.
type unsteady struct {
	*Memory
	mu   sync.Mutex
	dice *rand.Rand
}

func (q *unsteady) fails(oneIn int) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.dice.IntN(oneIn) == 0
}

var errGone = errors.New("the connection is gone")

func (q *unsteady) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	if q.fails(10) {
		return nil, errGone
	}
	jobs, err := q.Memory.Claim(ctx, queue, limit, lease)
	if len(jobs) > 0 && q.fails(20) {
		return nil, errGone // claimed all the same: they come back when their lease ends
	}
	return jobs, err
}

func (q *unsteady) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	if q.fails(10) {
		return false, errGone
	}
	return q.Memory.Extend(ctx, c, lease)
}

func (q *unsteady) Release(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	if q.fails(10) {
		return false, errGone
	}
	return q.Memory.Release(ctx, c, delay)
}

func (q *unsteady) Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	if q.fails(10) {
		return false, errGone
	}
	return q.Memory.Defer(ctx, c, delay)
}

func (q *unsteady) Complete(ctx context.Context, c Claim, out ...Outgoing) (bool, error) {
	if q.fails(10) {
		return false, errGone
	}
	done, err := q.Memory.Complete(ctx, c, out...)
	if q.fails(20) {
		return false, errGone
	}
	return done, err
}

// rounds is how long the long runs last: a few seconds by default, more with LIBREDI_LONG_RUN=20
// (docs/development.md).
func rounds(t *testing.T) int {
	t.Helper()
	n, err := strconv.Atoi(os.Getenv("LIBREDI_LONG_RUN"))
	if err != nil || n < 1 {
		return 1
	}
	return n
}

// settled is how many goroutines run, and how much memory is in use, once what ended has gone.
func settled() (goroutines int, heap uint64) {
	for range 5 {
		runtime.GC()
		time.Sleep(20 * time.Millisecond)
	}
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return runtime.NumGoroutine(), m.HeapAlloc
}

// A consumer that runs for a long time, on a queue and with handlers that fail in every way at
// random, runs every job, and holds no more at the end than after a while.
func TestLongRunOfTheConsumerLeavesNothingBehind(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	q := &unsteady{Memory: &Memory{}, dice: rand.New(rand.NewPCG(seed, 1))}
	var mu sync.Mutex
	done := map[string]bool{}
	dice := rand.New(rand.NewPCG(seed, 2))
	roll := func(n int) int { mu.Lock(); defer mu.Unlock(); return dice.IntN(n) }
	handler := func(ctx context.Context, job ClaimedJob, _ JobContext) error {
		switch roll(8) {
		case 0:
			return errors.New("partner server down")
		case 1:
			return retry.After(ErrBusy, time.Millisecond)
		case 2:
			<-ctx.Done() // never answers: its timeout ends it
			return ctx.Err()
		case 3:
			panic("a bug")
		case 4:
			time.Sleep(40 * time.Millisecond) // past a renewal of its lease
		}
		mu.Lock()
		defer mu.Unlock()
		done[string(job.Message)] = true
		return nil
	}
	c := consumer(t, q, handler, func(o *Options) {
		o.Concurrency, o.Lease, o.Heartbeat = 16, 200*time.Millisecond, 20*time.Millisecond
		o.Timeout, o.Poll, o.CompleteRetry = 60*time.Millisecond, time.Millisecond, time.Millisecond
		o.MaxAttempts = 1 << 20 // none is given up: every job must end
		o.Logger = slog.New(slog.DiscardHandler)
	})
	c.Start()
	defer c.Stop(time.Second)

	sent := 0
	round := func() (int, uint64) {
		for range 250 {
			if _, err := q.Send(t.Context(), "deliver", json.RawMessage(fmt.Sprintf(`{"n":%d}`, sent)), 0); err != nil {
				t.Fatal(err)
			}
			sent++
		}
		deadline := time.Now().Add(time.Minute)
		for {
			mu.Lock()
			n := len(done)
			mu.Unlock()
			s, _ := q.Stats(t.Context(), "deliver")
			if n == sent && s.Depth == 0 && s.InFlight == 0 && c.Running() == 0 {
				return settled()
			}
			if time.Now().After(deadline) {
				t.Fatalf("%d of %d jobs ran; the queue holds %+v", n, sent, s)
			}
			time.Sleep(time.Millisecond)
		}
	}
	round()
	goroutines, heap := round()
	warm := sent
	var endG int
	var endH uint64
	for range 3 * rounds(t) {
		endG, endH = round()
	}
	t.Logf("%d jobs; %d goroutines and %d KiB, then %d and %d KiB", sent, goroutines, heap>>10, endG, endH>>10)
	// The consumer's own, and what its backoff may be waiting on.
	if endG > goroutines+4 {
		t.Errorf("%d goroutines, %d at the start", endG, goroutines)
	}
	// The test itself remembers the jobs done, in 256 bytes each at most.
	if more := int64(endH) - int64(heap); more > int64(256*(sent-warm))+1<<20 {
		t.Errorf("%d KiB more on the heap", more>>10)
	}
}
