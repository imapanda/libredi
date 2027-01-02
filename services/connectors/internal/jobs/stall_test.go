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
	mu         sync.Mutex
	times      map[string]int
	unanswered map[string]int // the statements that ended without an answer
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
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.unanswered == nil {
		q.unanswered = map[string]int{}
	}
	q.unanswered[statement]++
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

func (q *silent) Commit(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	if err := q.wait(ctx, "commit"); err != nil {
		return false, err
	}
	return q.Memory.Commit(ctx, c, lease)
}

// A statement that never answers ends by itself, and the consumer goes on: it claims again, and
// the slot of a job it could not give back is free for the next one.
func TestConsumerGoesOnAfterAStatementThatNeverAnswers(t *testing.T) {
	for name, tc := range map[string]struct {
		statement string
		failure   error
		retryFor  time.Duration
	}{
		"claim":                        {"claim", nil, 0},
		"release":                      {"release", errors.New("partner down"), 0},
		"defer":                        {"defer", retry.After(ErrBusy, time.Millisecond), 0},
		"defer, in a partner's outage": {"defer", errors.New("partner down"), time.Hour},
		"dead letter":                  {"dead letter", retry.Permanent(errors.New("refused")), 0},
	} {
		t.Run(name, func(t *testing.T) {
			q := &silent{Memory: &Memory{}, times: map[string]int{tc.statement: 1}}
			send(t, q, `"first"`)
			send(t, q, `"second"`)
			second := make(chan struct{})
			c := consumer(t, q, func(_ context.Context, j ClaimedJob, _ JobContext) error {
				if string(j.Message) == `"first"` {
					return tc.failure
				}
				close(second)
				return nil
			}, func(o *Options) {
				o.Concurrency, o.RetryFor = 1, tc.retryFor
				o.Lease, o.Heartbeat = 3*time.Second, -1 // a statement takes a third of the lease at most
			})
			c.Start()
			defer c.Stop(time.Second)
			select {
			case <-second:
			case <-time.After(30 * time.Second):
				t.Fatalf("the second job never ran: the %s that never answered holds the consumer", tc.statement)
			}
		})
	}
}

// The worst case of a job that is not run, as it keeps stopping its worker or was interrupted past
// NoReturn: the statement that gives it up never answers.
func TestConsumerGoesOnAfterAJobItCannotGiveUp(t *testing.T) {
	for name, before := range map[string]func(*testing.T, *silent, *clock){
		"poison": func(t *testing.T, q *silent, clk *clock) { claimsOf(t, q, clk, 2) },
		"interrupted past NoReturn": func(t *testing.T, q *silent, clk *clock) {
			claimed, err := q.Claim(t.Context(), "deliver", 1, time.Second)
			if err != nil || len(claimed) != 1 {
				t.Fatalf("claimed %v, %v", claimed, err)
			}
			if ok, err := q.Commit(t.Context(), claimed[0].Claim, time.Second); !ok || err != nil {
				t.Fatalf("not marked: %v", err)
			}
			clk.Add(2 * time.Second)
		},
	} {
		t.Run(name, func(t *testing.T) {
			clk := &clock{now: time.Unix(1_700_000_000, 0)}
			q := &silent{Memory: &Memory{Now: clk.Now}, times: map[string]int{"dead letter": 1}}
			send(t, q, `"first"`)
			before(t, q, clk)
			ran := make(chan struct{})
			c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { close(ran); return nil },
				func(o *Options) { o.Concurrency, o.MaxAttempts, o.Heartbeat = 1, 2, -1 })
			c.Start()
			defer c.Stop(time.Second)
			eventually(t, "the dead letter under way", func() bool {
				q.mu.Lock()
				defer q.mu.Unlock()
				return q.times["dead letter"] == 0
			})
			send(t, q, `"second"`) // not before: the queue could give it first
			select {
			case <-ran:
			case <-time.After(30 * time.Second):
				t.Fatal("the second job never ran: the dead letter that never answered holds the consumer")
			}
		})
	}
}

// NoReturn lets nothing be sent while the database does not answer, and says so in time.
func TestNoReturnIsRefusedWhenTheDatabaseDoesNotAnswer(t *testing.T) {
	q := &silent{Memory: &Memory{}, times: map[string]int{"commit": 1}}
	send(t, q, `{}`)
	var runs, sent atomic.Int32
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		runs.Add(1)
		if err := NoReturn(ctx); err != nil {
			return err
		}
		sent.Add(1)
		return nil
	}, func(o *Options) {
		o.Concurrency = 1                        // the job is claimed again only once this run has let go
		o.Lease, o.Heartbeat = 3*time.Second, -1 // a statement takes a third of the lease at most
	})
	c.Start()
	defer c.Stop(time.Second)
	eventually(t, "the job run again and completed", func() bool {
		s, _ := q.Stats(t.Context(), "deliver")
		return sent.Load() == 1 && s.Depth == 0 && s.InFlight == 0
	})
	if runs.Load() != 2 {
		t.Fatalf("%d runs, want a second one after the refusal", runs.Load())
	}
}

// Stop returns in time, whatever the database does: Docker kills the process otherwise
// (stop_grace_period), with the deliveries that could still have finished.
func TestStopEndsWhileTheDatabaseDoesNotAnswer(t *testing.T) {
	q := &silent{Memory: &Memory{}, times: map[string]int{"release": -1}}
	for range 4 {
		send(t, q, `{}`)
	}
	send(t, q, `"ending"`)
	var running, cancelled atomic.Int32
	answer := make(chan struct{})
	c := consumer(t, q, func(ctx context.Context, j ClaimedJob, _ JobContext) error {
		if string(j.Message) == `"ending"` { // past NoReturn, and its step does not end in time
			err := NoReturn(ctx)
			running.Add(1)
			<-answer
			return err
		}
		running.Add(1)
		<-ctx.Done()
		cancelled.Add(1)
		return ctx.Err()
	}, func(o *Options) {
		o.Concurrency, o.Heartbeat = 6, -1 // and a slot to claim for
		o.Lease = time.Hour                // a third of it, the limit of any other statement, is far beyond that of Stop
	})
	c.Start()
	eventually(t, "five jobs running", func() bool { return running.Load() == 5 })
	q.mu.Lock()
	q.times["claim"] = -1
	q.mu.Unlock()
	time.Sleep(20 * time.Millisecond) // a claim is under way, which has 20 s to answer otherwise
	stopped := make(chan StopReport, 1)
	go func() { stopped <- c.Stop(50 * time.Millisecond) }()
	// No delivery goes on while the jobs are given back, one by one, to a database that is away.
	eventually(t, "the four deliveries cancelled", func() bool { return cancelled.Load() == 4 })
	// The job past NoReturn had its time while the others were given back: its answer, which comes
	// after that, is waited for no more.
	go func() {
		defer close(answer)
		for given := 0; given < 4; time.Sleep(time.Millisecond) {
			q.mu.Lock()
			given = q.unanswered["release"]
			q.mu.Unlock()
		}
		time.Sleep(endingGrace / 2)
	}()
	select {
	case report := <-stopped:
		if report != (StopReport{Left: 4, Completing: 1}) {
			t.Errorf("report %+v, want the five jobs left to their leases", report)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("Stop still waits for the database")
	}
}

// The jobs of a claim that answers just after the stop are given back, not left to their lease.
func TestStopGivesBackTheJobsOfAClaimUnderWay(t *testing.T) {
	q := &late{Memory: &Memory{}, claiming: make(chan struct{})}
	send(t, q, `{}`)
	c := consumer(t, q, func(context.Context, ClaimedJob, JobContext) error { t.Error("the job ran"); return nil },
		func(o *Options) { o.Lease = time.Minute })
	c.Start()
	<-q.claiming
	c.Stop(5 * time.Second)
	if got, err := q.Memory.Claim(t.Context(), "deliver", 1, time.Minute); err != nil || len(got) != 1 {
		t.Fatalf("claimed %v, %v; want the job ready at once", got, err)
	}
}

// late is a queue whose claims take a tenth of a second.
type late struct {
	*Memory
	once     sync.Once
	claiming chan struct{}
}

func (q *late) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	q.once.Do(func() { close(q.claiming) })
	select {
	case <-ctx.Done():
		_, _ = q.Memory.Claim(ctx, queue, limit, lease) // the database took them, and nobody knows
		return nil, ctx.Err()
	case <-time.After(100 * time.Millisecond):
		return q.Memory.Claim(ctx, queue, limit, lease)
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
	t.Cleanup(func() { proxy.partition(false) }) // before the pools close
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
	first := make(chan struct{}, 1)
	c := consumer(t, q, func(ctx context.Context, _ ClaimedJob, _ JobContext) error {
		if runs.Add(1) > 1 {
			return nil
		}
		proxy.partition(true)
		<-ctx.Done()
		first <- struct{}{}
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
	case <-first:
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
