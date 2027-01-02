package service

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/jobs"
)

// countingQueue counts the jobs taken and those given back.
type countingQueue struct {
	*jobs.Memory
	mu               sync.Mutex
	claimed, givenUp int
}

func (q *countingQueue) ClaimExcept(ctx context.Context, queue string, limit int, lease time.Duration, leaveOut []string) ([]jobs.ClaimedJob, error) {
	got, err := q.Memory.ClaimExcept(ctx, queue, limit, lease, leaveOut)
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

// Many files wait for endpoints that take two at a time, a second each. What each costs the queue
// does not depend on how many wait, nor on how many endpoints are full; they arrive in the order
// they were sent, and a file for another endpoint, sent after them all, does not wait for them. In
// simulated time. From the session that solved the same problem in another way (#864).
func TestABacklogCostsOneClaimAFileAndHoldsUpNobody(t *testing.T) {
	for _, c := range []struct{ full, waiting int }{{1, 50}, {1, 500}, {2, 300}, {3, 300}} {
		t.Run(fmt.Sprintf("%d endpoints, %d files each", c.full, c.waiting), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { backlog(t, c.full, c.waiting) })
		})
	}
}

func backlog(t *testing.T, full, waiting int) {
	q := &countingQueue{Memory: &jobs.Memory{}}
	var mu sync.Mutex
	order := map[string][]string{}
	other := time.Duration(-1) // not delivered
	start := time.Now()
	s := &Service{perEndpoint: 2, log: slog.New(slog.NewTextHandler(io.Discard, nil)), senders: map[string]sender{
		senderKey("test", "partner"): func(context.Context, Delivery) error { other = time.Since(start); return nil },
	}}
	var sent []jobs.Outgoing
	add := func(endpoint, name string) {
		sent = append(sent, jobs.Outgoing{Queue: DefaultQueue, Group: senderKey("test", endpoint),
			Message: envelope(t, "55555555-5555-4555-8555-555555555555", map[string]any{
				"endpoint": endpoint, "fileName": name, "archiveSha256": fmt.Sprintf("%064d", 0)})})
	}
	for e := range full {
		endpoint := fmt.Sprintf("erp-%d", e)
		s.senders[senderKey("test", endpoint)] = func(_ context.Context, d Delivery) error {
			mu.Lock()
			order[endpoint] = append(order[endpoint], d.FileName)
			mu.Unlock()
			time.Sleep(time.Second)
			return nil
		}
		for i := range waiting {
			add(endpoint, fmt.Sprintf("orders-%04d.csv", i))
		}
	}
	add("partner", "invoice.edi")
	// Sent with their groups, as the end of another job sends them.
	if _, err := q.Send(t.Context(), DefaultQueue, []byte(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	first, err := q.Memory.Claim(t.Context(), DefaultQueue, 1, time.Minute)
	if err != nil || len(first) != 1 {
		t.Fatalf("claim: %v, %v", first, err)
	}
	if ok, err := q.Complete(t.Context(), first[0].Claim, sent...); !ok || err != nil {
		t.Fatalf("send: %v, %v", ok, err)
	}

	c, err := jobs.NewConsumer(jobs.Options{Queue: q, Queues: []string{DefaultQueue}, Handler: s.handle, Busy: s.busyGroups,
		Concurrency: 8, Logger: s.log})
	if err != nil {
		t.Fatal(err)
	}
	c.Start()
	// Two at a time, a second each: half a second for each file, and a little for the queue.
	time.Sleep(time.Duration(waiting)*time.Second/2 + 30*time.Second)
	c.Stop(time.Second)
	if left, err := q.Stats(t.Context(), DefaultQueue); err != nil || left != (jobs.Stats{}) {
		t.Fatalf("%+v, %v left after the time they take", left, err)
	}
	for endpoint, names := range order {
		if len(names) != waiting {
			t.Fatalf("%s: %d files delivered", endpoint, len(names))
		}
		sorted := slices.Sorted(slices.Values(names))
		for i, name := range names {
			// Two start at the same moment: a file may pass the one beside it, and no other.
			if at := slices.Index(sorted, name); at < i-1 || at > i+1 {
				t.Fatalf("%s: file %d was delivered in place %d", endpoint, at, i)
			}
		}
	}
	if len(order) != full || other < 0 || other > 2*time.Second {
		t.Fatalf("%d endpoints served; the file of another endpoint waited %v", len(order), other)
	}
	if files := full*waiting + 1; q.claimed != files || q.givenUp != 0 {
		t.Fatalf("%d files: %d claims, %d given back", files, q.claimed, q.givenUp)
	}
}
