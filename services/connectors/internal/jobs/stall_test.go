package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// A database that stops answering with its connections open, as behind a network partition: no
// statement fails by itself, and none may hold the consumer (#610).

// silent is a queue whose named statements never answer: the first n of them, or all with n < 0.
type silent struct {
	*Memory
	mu    sync.Mutex
	times map[string]int
}

func (q *silent) wait(ctx context.Context, statement string) error {
	q.mu.Lock()
	n := q.times[statement]
	if n > 0 {
		q.times[statement]--
	}
	q.mu.Unlock()
	if n == 0 {
		return nil
	}
	<-ctx.Done()
	return ctx.Err()
}

func (q *silent) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	if err := q.wait(ctx, "claim"); err != nil {
		return nil, err
	}
	return q.Memory.Claim(ctx, queue, limit, lease)
}

func (q *silent) Release(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	if err := q.wait(ctx, "release"); err != nil {
		return false, err
	}
	return q.Memory.Release(ctx, c, delay)
}

func (q *silent) Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	if err := q.wait(ctx, "defer"); err != nil {
		return false, err
	}
	return q.Memory.Defer(ctx, c, delay)
}

func (q *silent) DeadLetter(ctx context.Context, c Claim, reason string, then ...Outgoing) (bool, error) {
	if err := q.wait(ctx, "dead letter"); err != nil {
		return false, err
	}
	return q.Memory.DeadLetter(ctx, c, reason, then...)
}

// A statement that never answers ends by itself, and the consumer goes on: it claims again, and
// the slot of a job it could not give back is free for the next one.
func TestConsumerGoesOnAfterAStatementThatNeverAnswers(t *testing.T) {
	for statement, failure := range map[string]error{
		"claim":       nil,
		"release":     errors.New("partner down"),
		"defer":       retry.After(ErrBusy, time.Millisecond),
		"dead letter": retry.Permanent(errors.New("refused")),
	} {
		t.Run(statement, func(t *testing.T) {
			q := &silent{Memory: &Memory{}, times: map[string]int{statement: 1}}
			send(t, q, `"first"`)
			send(t, q, `"second"`)
			second := make(chan struct{})
			c := consumer(t, q, func(_ context.Context, j ClaimedJob, _ JobContext) error {
				if string(j.Message) == `"first"` {
					return failure
				}
				close(second)
				return nil
			}, func(o *Options) { o.Concurrency, o.Lease, o.Heartbeat = 1, 3*time.Second, -1 }) // a statement takes a third of the lease at most
			c.Start()
			defer c.Stop(time.Second)
			select {
			case <-second:
			case <-time.After(10 * time.Second):
				t.Fatalf("the second job never ran: the %s that never answered holds the consumer", statement)
			}
		})
	}
}

// The worst case of a poison job: the statement that gives it up never answers.
func TestConsumerGoesOnAfterAPoisonJobItCannotGiveUp(t *testing.T) {
	clk := &clock{now: time.Unix(1_700_000_000, 0)}
	q := &silent{Memory: &Memory{Now: clk.Now}, times: map[string]int{"dead letter": 1}}
	send(t, q, `"first"`)
	claimsOf(t, q, clk, 2)
	send(t, q, `"second"`)
	ran := make(chan struct{})
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { close(ran); return nil },
		func(o *Options) { o.Concurrency, o.MaxAttempts, o.Heartbeat = 1, 2, -1 })
	c.Start()
	defer c.Stop(time.Second)
	select {
	case <-ran:
	case <-time.After(10 * time.Second):
		t.Fatal("the second job never ran: the dead letter that never answered holds the consumer")
	}
}

// Stop returns in time, whatever the database does: Docker kills the process otherwise
// (stop_grace_period), with the deliveries that could still have finished.
func TestStopEndsWhileTheDatabaseDoesNotAnswer(t *testing.T) {
	q := &silent{Memory: &Memory{}, times: map[string]int{"release": -1}}
	for range 4 {
		send(t, q, `{}`)
	}
	var running atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		running.Add(1)
		<-ctx.Done()
		return ctx.Err()
	}, func(o *Options) { o.Heartbeat = -1 })
	c.Start()
	eventually(t, "four jobs running", func() bool { return running.Load() == 4 })
	q.mu.Lock()
	q.times["claim"] = -1
	q.mu.Unlock()
	stopped := make(chan StopReport, 1)
	go func() { stopped <- c.Stop(50 * time.Millisecond) }()
	select {
	case report := <-stopped:
		if report.Released != 0 {
			t.Errorf("report %+v: nothing could be given back", report)
		}
	case <-time.After(4 * time.Second): // a claim and one release for the four jobs: 1 s each
		t.Fatal("Stop still waits for the database")
	}
}

// link is a proxy in front of PostgreSQL that holds every byte while it is cut.
type link struct {
	ln   net.Listener
	mu   sync.Mutex
	cond *sync.Cond
	cut  bool
}

func newLink(t *testing.T, target string) *link {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l := &link{ln: ln}
	l.cond = sync.NewCond(&l.mu)
	pipe := func(dst, src net.Conn) {
		defer func() { _ = dst.Close(); _ = src.Close() }()
		buf := make([]byte, 16<<10)
		for {
			n, err := src.Read(buf)
			l.mu.Lock()
			for l.cut {
				l.cond.Wait()
			}
			l.mu.Unlock()
			if _, werr := dst.Write(buf[:n]); err != nil || werr != nil {
				return
			}
		}
	}
	go func() {
		for {
			client, err := ln.Accept()
			if err != nil {
				return
			}
			server, err := net.Dial("tcp", target)
			if err != nil {
				_ = client.Close()
				continue
			}
			go pipe(server, client)
			go pipe(client, server)
		}
	}()
	t.Cleanup(func() { _ = ln.Close(); l.partition(false) })
	return l
}

func (l *link) partition(on bool) {
	l.mu.Lock()
	l.cut = on
	l.mu.Unlock()
	l.cond.Broadcast()
}

// The same with a real PostgreSQL behind a partition: the delivery stops at the end of its
// lease, and once the network is back the job is taken again and ends once, with one result.
func TestAJobSurvivesAPartitionOfPostgreSQL(t *testing.T) {
	raw := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL is not set")
	}
	direct, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	proxy := newLink(t, direct.Host)
	through := *direct
	through.Host = proxy.ln.Addr().String()
	pool := func(u *url.URL) *Postgres {
		p, err := pgxpool.New(t.Context(), u.String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(p.Close)
		return &Postgres{Pool: p}
	}
	admin, q := pool(direct), pool(&through)
	const queue, results = "t_partition", "t_partition_results"
	for _, name := range []string{queue, queue + DeadLetterSuffix, results, results + DeadLetterSuffix} {
		_, _ = admin.Pool.Exec(t.Context(), "select pgmq.drop_queue($1)", name)
	}
	if err := errors.Join(admin.Create(t.Context(), queue), admin.Create(t.Context(), results)); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Send(t.Context(), queue, json.RawMessage(`{}`), 0); err != nil {
		t.Fatal(err)
	}
	const lease = 2 * time.Second
	var runs atomic.Int32
	first := make(chan time.Duration, 1)
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		if runs.Add(1) > 1 {
			return nil
		}
		proxy.partition(true)
		started := time.Now()
		<-ctx.Done()
		first <- time.Since(started)
		return ctx.Err()
	}, func(o *Options) {
		o.Queues, o.Lease, o.Heartbeat = []string{queue}, lease, lease/4
		o.Result = func(ClaimedJob, error) []Outgoing {
			return []Outgoing{{Queue: results, Message: json.RawMessage(`{}`)}}
		}
	})
	c.Start()
	defer c.Stop(time.Second)
	select {
	case after := <-first:
		if after > 2*lease {
			t.Errorf("the delivery went on %v after the partition, its lease is %v", after, lease)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the delivery never stopped: its lease ended long ago")
	}
	proxy.partition(false)
	deadline := time.Now().Add(30 * time.Second)
	for {
		left, err := admin.Stats(t.Context(), queue)
		if err != nil {
			t.Fatal(err)
		}
		if runs.Load() == 2 && left.Depth == 0 && left.InFlight == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d runs, %+v: the job did not end once the network was back", runs.Load(), left)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if got, err := admin.Stats(t.Context(), results); err != nil || got.Depth != 1 {
		t.Fatalf("%d results, %v; want one", got.Depth, err)
	}
}
