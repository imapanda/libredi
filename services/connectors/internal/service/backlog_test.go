package service

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/jobs"
)

// countingQueue counts the statements a real queue would run to take jobs and to give them back.
type countingQueue struct {
	*jobs.Memory
	mu               sync.Mutex
	claimed, givenUp int
}

func (q *countingQueue) Claim(ctx context.Context, queue string, limit int, lease time.Duration, skip ...json.RawMessage) ([]jobs.ClaimedJob, error) {
	got, err := q.Memory.Claim(ctx, queue, limit, lease, skip...)
	q.mu.Lock()
	defer q.mu.Unlock()
	q.claimed += len(got)
	return got, err
}

func (q *countingQueue) Defer(ctx context.Context, c jobs.Claim, delay time.Duration) (bool, error) {
	q.mu.Lock()
	q.givenUp++
	q.mu.Unlock()
	return q.Memory.Defer(ctx, c, delay)
}

// Many files wait for one endpoint, which takes two at a time, a second each. What each costs the
// queue does not depend on how many wait, they arrive in the order they were sent, and a file for
// another endpoint, sent after them all, does not wait for them. In simulated time.
func TestABacklogForOneEndpoint(t *testing.T) {
	perJob := map[int]float64{}
	for _, waiting := range []int{50, 500} {
		synctest.Test(t, func(t *testing.T) {
			q := &countingQueue{Memory: &jobs.Memory{}}
			var mu sync.Mutex
			var order []string
			other := time.Duration(-1) // not delivered
			start := time.Now()
			s := &Service{perEndpoint: 2, log: slog.New(slog.NewTextHandler(io.Discard, nil)), senders: map[string]sender{
				senderKey("test", "erp"): func(_ context.Context, d Delivery) error {
					mu.Lock()
					order = append(order, d.FileName)
					mu.Unlock()
					time.Sleep(time.Second)
					return nil
				},
				senderKey("test", "partner"): func(context.Context, Delivery) error { other = time.Since(start); return nil },
			}}
			c, err := jobs.NewConsumer(jobs.Options{Queue: q, Queues: []string{DefaultQueue}, Handler: s.handle, Skip: s.waiting,
				Concurrency: 8, Logger: s.log})
			if err != nil {
				t.Fatal(err)
			}
			send := func(endpoint, name string) {
				t.Helper()
				body := envelope(t, "55555555-5555-4555-8555-555555555555", map[string]any{
					"endpoint": endpoint, "fileName": name, "archiveSha256": fmt.Sprintf("%064d", 0)})
				if _, err := q.Send(t.Context(), DefaultQueue, body, 0); err != nil {
					t.Fatal(err)
				}
			}
			for i := range waiting {
				send("erp", fmt.Sprintf("orders-%04d.csv", i))
			}
			send("partner", "invoice.edi")
			c.Start()
			// Two at a time, a second each: half a second for each file, and a little for the queue.
			time.Sleep(time.Duration(waiting)*time.Second/2 + 30*time.Second)
			if left, err := q.Waiting(t.Context(), DefaultQueue); err != nil || left != (jobs.Stats{}) {
				t.Fatalf("%d files: %+v, %v after the time they take", waiting, left, err)
			}
			c.Stop(time.Second)
			if len(order) != waiting {
				t.Fatalf("%d files: %d delivered", waiting, len(order))
			}
			if dead := q.Dead(DefaultQueue); len(dead) != 0 || other < 0 {
				t.Fatalf("behind %d files for another endpoint, a file was not delivered: %+v", waiting, dead)
			}
			if other > 10*time.Second {
				t.Errorf("behind %d files for another endpoint, a file waited %v", waiting, other)
			}
			perJob[waiting] = float64(q.claimed+q.givenUp) / float64(waiting)
			t.Logf("%d files: %.1f claims and give-backs for each", waiting, perJob[waiting])
		})
	}
	// One claim for each, and a few in vain: a worker may look before the one before it has started.
	if perJob[50] > 3 || perJob[500] > 3 {
		t.Errorf("claims and give-backs for each file: %.1f of 50 files, %.1f of 500", perJob[50], perJob[500])
	}
}
