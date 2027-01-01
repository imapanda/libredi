package jobs

import (
	"context"
	"encoding/json"
	"testing"
	"testing/synctest"
	"time"
)

// slowSearch is a queue whose claims take a while when they leave jobs aside, as those of a table
// where many wait, and counts them.
type slowSearch struct {
	*Memory
	takes    time.Duration
	searches int
}

func (q *slowSearch) Claim(ctx context.Context, queue string, limit int, lease time.Duration, skip ...json.RawMessage) ([]ClaimedJob, error) {
	if len(skip) > 0 {
		q.searches++
		time.Sleep(q.takes)
	}
	return q.Memory.Claim(ctx, queue, limit, lease, skip...)
}

// A search that finds as many jobs as can run is not followed by a pause: what waits for another
// endpoint behind many skipped jobs is done at the pace of the searches, not at a tenth of it.
func TestSearchesThatFindEnoughAreNotPaced(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		q := &slowSearch{Memory: &Memory{}, takes: 100 * time.Millisecond}
		send(t, q.Memory, `{"type":"transport.deliver","payload":{"endpoint":"slow"}}`)
		const others = 40
		for range others {
			send(t, q.Memory, `{"type":"transport.deliver","payload":{"endpoint":"fast"}}`)
		}
		done := make(chan struct{}, others)
		c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, Logger: quiet, Concurrency: 4,
			Skip:    func() []json.RawMessage { return []json.RawMessage{json.RawMessage(`{"payload":{"endpoint":"slow"}}`)} },
			Handler: func(context.Context, ClaimedJob, JobContext) error { done <- struct{}{}; return nil }})
		if err != nil {
			t.Fatal(err)
		}
		started := time.Now()
		c.Start()
		for range others {
			<-done
		}
		if took := time.Since(started); took > 3*time.Second { // about 10 searches of 100 ms; paced, 11 s
			t.Errorf("%d jobs behind the skipped one took %v", others, took)
		}
		c.Stop(time.Second)
	})
}

// However long the search for a job behind those that wait, the searches take a small part of the
// time: the next one comes ten times later than the last one took, and 5 s later at most.
func TestSearchesPastWaitingJobsArePacedByTheirCost(t *testing.T) {
	for takes, want := range map[time.Duration][2]int{
		0:                      {115, 121}, // one every Poll, 500 ms
		100 * time.Millisecond: {50, 56},   // one every 1.1 s
		2 * time.Second:        {7, 10},    // one every 7 s, not every 22 s
	} {
		synctest.Test(t, func(t *testing.T) {
			q := &slowSearch{Memory: &Memory{}, takes: takes}
			send(t, q.Memory, `{"type":"transport.deliver","payload":{"endpoint":"slow"}}`)
			c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, Logger: quiet,
				Skip:    func() []json.RawMessage { return []json.RawMessage{json.RawMessage(`{"payload":{"endpoint":"slow"}}`)} },
				Handler: func(context.Context, ClaimedJob, JobContext) error { t.Error("a job left aside ran"); return nil }})
			if err != nil {
				t.Fatal(err)
			}
			c.Start()
			time.Sleep(time.Minute)
			c.Stop(time.Second)
			if q.searches < want[0] || q.searches > want[1] {
				t.Errorf("searches of %v: %d in a minute, want %d to %d", takes, q.searches, want[0], want[1])
			}
		})
	}
}
