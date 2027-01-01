package jobs

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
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
