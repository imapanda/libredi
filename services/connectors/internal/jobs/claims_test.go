package jobs

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// faulty is a memory queue whose claims, or hand-backs, fail after doing their work.
type faulty struct {
	*Memory
	claimErr, deferErr error
	onClaim            func()
}

func (f *faulty) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	jobs, err := f.Memory.Claim(ctx, queue, limit, lease)
	if len(jobs) > 0 {
		if f.onClaim != nil {
			f.onClaim()
		}
		return jobs, f.claimErr
	}
	return jobs, err
}

func (f *faulty) Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	if f.deferErr != nil {
		return false, f.deferErr
	}
	return f.Memory.Defer(ctx, c, delay)
}

// syncBuffer is a log that several goroutines write.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func TestConsumerRunsTheJobsClaimedBeforeAClaimFailed(t *testing.T) {
	q := &faulty{Memory: &Memory{}, claimErr: errors.New("connection reset")}
	if _, err := q.Send(t.Context(), "deliver", []byte(`{"type":"transport.deliver"}`), 0); err != nil {
		t.Fatal(err)
	}
	var log syncBuffer
	ran := make(chan string, 1)
	c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, Poll: time.Millisecond,
		Logger:  slog.New(slog.NewJSONHandler(&log, nil)),
		Handler: func(_ context.Context, j ClaimedJob, _ JobContext) error { ran <- j.ID; return nil }})
	if err != nil {
		t.Fatal(err)
	}
	c.Start()
	defer c.Stop(time.Second)
	select {
	case <-ran:
	case <-time.After(10 * time.Second):
		t.Fatal("a job that was claimed did not run")
	}
	if !strings.Contains(log.String(), "could not claim jobs") {
		t.Fatalf("the failure was not logged: %s", log.String())
	}
}

func TestConsumerSaysWhenAJobCouldNotBeGivenBackWhileStopping(t *testing.T) {
	q := &faulty{Memory: &Memory{}, deferErr: errors.New("connection reset")}
	if _, err := q.Send(t.Context(), "deliver", []byte(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	var log syncBuffer
	c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, Poll: time.Millisecond,
		Logger:  slog.New(slog.NewJSONHandler(&log, nil)),
		Handler: func(context.Context, ClaimedJob, JobContext) error { t.Error("run while stopping"); return nil }})
	if err != nil {
		t.Fatal(err)
	}
	stopped := make(chan struct{})
	q.onClaim = func() { // the order to stop comes while the job is claimed
		go func() { c.Stop(time.Second); close(stopped) }()
		for !c.stopping() {
			time.Sleep(time.Millisecond)
		}
	}
	c.Start()
	<-stopped
	if !strings.Contains(log.String(), "could not give a job back while stopping") {
		t.Fatalf("log: %s", log.String())
	}
}

func TestStretchesGoThroughEveryGroupOnceButThoseLeftOut(t *testing.T) {
	groups := []string{"", "a", "a\x01", "ab", "b", "test/9", "é", strings.Repeat("\U0010FFFF", maxGroup/4)}
	for _, after := range append(groups, "aa", "zz") {
		for mask := range 1 << len(groups) {
			var leaveOut, want []string
			for i, g := range groups {
				if mask>>i&1 == 1 {
					leaveOut = append(leaveOut, g)
				}
			}
			for _, wraps := range []bool{false, true} {
				for _, g := range groups {
					if (g <= after) == wraps && !slices.Contains(leaveOut, g) {
						want = append(want, g)
					}
				}
			}
			var got []string
			first, beyond := stretches(after, leaveOut)
			for i := range first {
				for _, g := range groups {
					if g >= first[i] && g < beyond[i] {
						got = append(got, g)
					}
				}
			}
			if !slices.Equal(got, want) {
				t.Fatalf("after %q without %q: %q, want %q", after, leaveOut, got, want)
			}
		}
	}
}

// counting counts the jobs taken and given back.
type counting struct {
	*Memory
	taken, deferred atomic.Int64
}

func (c *counting) ClaimExcept(ctx context.Context, queue string, limit int, lease time.Duration, leaveOut []string) ([]ClaimedJob, error) {
	jobs, err := c.Memory.ClaimExcept(ctx, queue, limit, lease, leaveOut)
	c.taken.Add(int64(len(jobs)))
	return jobs, err
}

func (c *counting) Defer(ctx context.Context, claim Claim, delay time.Duration) (bool, error) {
	c.deferred.Add(1)
	return c.Memory.Defer(ctx, claim, delay)
}

// 200 deliveries wait for an endpoint that takes one at a time: they stay in the queue, and those
// of another endpoint go.
func TestConsumerLeavesTheJobsOfABusyGroupInTheQueue(t *testing.T) {
	q := &counting{Memory: &Memory{}}
	send := func(group string, n int) {
		for range n {
			q.mu.Lock()
			q.sendLocked([]Outgoing{{Queue: "deliver", Message: []byte(`{}`), Group: group}})
			q.mu.Unlock()
		}
	}
	send("slow", 200)
	send("quick", 20)
	var quick atomic.Int64
	slow := make(chan struct{})
	c, err := NewConsumer(Options{Queue: q, Queues: []string{"deliver"}, Concurrency: 4, Poll: time.Millisecond,
		Busy: func(running map[string]int) []string {
			if running["slow"] > 0 {
				return []string{"slow"}
			}
			return nil
		},
		Handler: func(_ context.Context, j ClaimedJob, _ JobContext) error {
			if j.Group == "slow" {
				<-slow
			} else {
				quick.Add(1)
			}
			return nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	c.Start()
	for deadline := time.Now().Add(10 * time.Second); quick.Load() < 20; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d deliveries to the quick endpoint", quick.Load())
		}
	}
	time.Sleep(50 * time.Millisecond) // the consumer goes on looking
	if taken, back := q.taken.Load(), q.deferred.Load(); taken != 21 || back != 0 {
		t.Fatalf("%d jobs taken, %d given back; want 21 and 0", taken, back)
	}
	close(slow)
	c.Stop(time.Second)
}
