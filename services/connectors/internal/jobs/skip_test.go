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
