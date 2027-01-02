package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Postgres is the Queue on pgmq (docs/jobs.md, "For the PostgreSQL implementation"). A claim
// is a statement on pgmq's own table (claims.go); read_ct is the attempt. Extend, Complete,
// Release and DeadLetter are statements on it too, with read_ct in the WHERE, because pgmq's
// functions take the message id only and would not fence a holder that lost its lease.
// read_ct alone is the fence, as in @libredi/queue: every claim increments it under a row
// lock, so a holder whose lease ran out still holds the job as long as nobody claimed it
// again, and may finish it. A Postgres is one consumer of its queues: it keeps where its
// claims are between their groups.
type Postgres struct {
	Pool *pgxpool.Pool

	mu      sync.Mutex
	cursors map[string]*queueCursor // by queue
}

func tables(queue string) (q, a string, err error) {
	if err := CheckQueue(queue); err != nil {
		return "", "", err
	}
	return pgx.Identifier{"pgmq", "q_" + queue}.Sanitize(), pgx.Identifier{"pgmq", "a_" + queue}.Sanitize(), nil
}

func seconds(d time.Duration) float64 { return d.Seconds() }

// Create creates the queue and its dead-letter queue if they do not exist. It is for
// tests and development: in a deployment the database migrations create the queues and
// grant the services their rights, and a service only checks them (CheckQueues).
func (p *Postgres) Create(ctx context.Context, queue string) error {
	if err := checkWithDeadLetter(queue); err != nil {
		return err
	}
	for _, name := range []string{queue, queue + DeadLetterSuffix} {
		if _, err := p.Pool.Exec(ctx, "select pgmq.create($1)", name); err != nil {
			return fmt.Errorf("jobs: create %s: %w", name, err)
		}
	}
	table, _, err := tables(queue)
	if err != nil {
		return err
	}
	for _, statement := range indexes(queue, table) {
		if _, err := p.Pool.Exec(ctx, statement); err != nil {
			return fmt.Errorf("jobs: index %s: %w", queue, err)
		}
	}
	return nil
}

// Send implements Queue.
func (p *Postgres) Send(ctx context.Context, queue string, message json.RawMessage, delay time.Duration) (string, error) {
	if err := CheckQueue(queue); err != nil {
		return "", err
	}
	var id int64
	err := p.Pool.QueryRow(ctx, "select * from pgmq.send($1::text, $2::jsonb, $3::integer)",
		queue, string(message), int(math.Ceil(seconds(delay)))).Scan(&id)
	if err != nil {
		return "", fmt.Errorf("jobs: send to %s: %w", queue, err)
	}
	return strconv.FormatInt(id, 10), nil
}

func msgID(c Claim) (int64, error) {
	id, err := strconv.ParseInt(c.ID, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("jobs: bad job id %q", c.ID)
	}
	return id, nil
}

// committed is the key of the headers of a job that marks it (Commit).
const committed = "committed"

// setVT moves the end of a held claim's lease to now + d, and sets what else is given.
func (p *Postgres) setVT(ctx context.Context, c Claim, d time.Duration, also string) (bool, error) {
	q, _, err := tables(c.Queue)
	if err != nil {
		return false, err
	}
	id, err := msgID(c)
	if err != nil {
		return false, err
	}
	tag, err := p.Pool.Exec(ctx, "update "+q+` set vt = clock_timestamp() + make_interval(secs => $3)`+also+`
		where msg_id = $1 and read_ct = $2`, id, c.Attempt, seconds(d))
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

// Extend implements Queue. As at the claim, the lease of a job claimed before lasts from one to
// two times as long, at random: the jobs that one process had in hand when it died come back at
// different moments, and not together at each attempt with the one that kills it (#903).
func (p *Postgres) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	if c.Attempt > 1 && lease > 0 {
		lease += rand.N(lease)
	}
	return p.setVT(ctx, c, lease, "")
}

// Commit implements Queue.
func (p *Postgres) Commit(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	return p.setVT(ctx, c, lease, `, headers = coalesce(headers, '{}') || '{"`+committed+`": true}'`)
}

// Defer implements Queue: read_ct goes back to what it was before the claim, and the mark of Commit goes.
func (p *Postgres) Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	q, _, err := tables(c.Queue)
	if err != nil {
		return false, err
	}
	id, err := msgID(c)
	if err != nil {
		return false, err
	}
	tag, err := p.Pool.Exec(ctx, "update "+q+` set vt = clock_timestamp() + make_interval(secs => $3),
		read_ct = read_ct - 1, headers = headers - '`+committed+`' where msg_id = $1 and read_ct = $2 and read_ct > 0`, id, c.Attempt, seconds(delay))
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

// Release implements Queue.
func (p *Postgres) Release(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	return p.setVT(ctx, c, delay, `, headers = headers - '`+committed+`'`)
}

// remove deletes a held claim, inside tx, and returns its message and its group; ok is false
// when the claim is no longer held (another worker claimed the job since).
func remove(ctx context.Context, tx pgx.Tx, c Claim) (msg json.RawMessage, group string, ok bool, err error) {
	q, _, err := tables(c.Queue)
	if err != nil {
		return nil, "", false, err
	}
	id, err := msgID(c)
	if err != nil {
		return nil, "", false, err
	}
	err = tx.QueryRow(ctx, "delete from "+q+" where msg_id = $1 and read_ct = $2 returning message, coalesce(headers->>'"+groupHeader+"', '')",
		id, c.Attempt).Scan(&msg, &group)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", false, nil
	}
	return msg, group, err == nil, err
}

// Complete implements Queue: the job is deleted, as @libredi/queue does by default, and
// the outgoing messages (the transport.result) are sent in the same transaction.
func (p *Postgres) Complete(ctx context.Context, c Claim, then ...Outgoing) (bool, error) {
	if err := checkOutgoing(then); err != nil {
		return false, err
	}
	var done bool
	err := pgx.BeginFunc(ctx, p.Pool, func(tx pgx.Tx) error {
		var err error
		if _, _, done, err = remove(ctx, tx, c); err != nil || !done {
			return err
		}
		return sendAll(ctx, tx, then)
	})
	return done, err
}

func checkOutgoing(out []Outgoing) error {
	for _, o := range out {
		if err := CheckQueue(o.Queue); err != nil {
			return err
		}
		if len(o.Group) > maxGroup || strings.ContainsRune(o.Group, 0) || !utf8.ValidString(o.Group) {
			return fmt.Errorf("jobs: the group of a message is an identifier of %d bytes at most", maxGroup)
		}
	}
	return nil
}

// sendAll sends the outgoing messages inside tx, so they commit with the end of the job.
func sendAll(ctx context.Context, tx pgx.Tx, out []Outgoing) error {
	for _, o := range out {
		if err := sendIn(ctx, tx, o); err != nil {
			return fmt.Errorf("jobs: send to %s: %w", o.Queue, err)
		}
	}
	return nil
}

func sendIn(ctx context.Context, tx pgx.Tx, o Outgoing) error {
	with, err := headers(o.Group)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "select pgmq.send($1::text, $2::jsonb, $3::jsonb)", o.Queue, string(o.Message), with)
	return err
}

// ErrMissingQueue means a queue the service needs does not exist in the database.
var ErrMissingQueue = errors.New("jobs: queue missing")

// CheckQueues verifies that the queues exist, without creating them: queues are created
// by the database migrations, with their privileges, and a service role may not create
// them. to_regclass needs no privilege on the tables themselves.
func (p *Postgres) CheckQueues(ctx context.Context, queues ...string) error {
	var missing []string
	for _, queue := range queues {
		q, _, err := tables(queue)
		if err != nil {
			return err
		}
		var exists bool
		if err := p.Pool.QueryRow(ctx, "select to_regclass($1) is not null", q).Scan(&exists); err != nil {
			return fmt.Errorf("jobs: check queue %s: %w", queue, err)
		}
		if !exists {
			missing = append(missing, queue)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("%w: %v; the database migrations create them (pgmq.create), run them first", ErrMissingQueue, missing)
	}
	return nil
}

// DeadLetter implements Queue: in one transaction, the job is deleted and a DeadLetter,
// which holds the whole message, is sent to "<queue>_dlq", as @libredi/queue does.
func (p *Postgres) DeadLetter(ctx context.Context, c Claim, reason string, then ...Outgoing) (bool, error) {
	if err := checkWithDeadLetter(c.Queue); err != nil {
		return false, err
	}
	if err := checkOutgoing(then); err != nil {
		return false, err
	}
	var done bool
	err := pgx.BeginFunc(ctx, p.Pool, func(tx pgx.Tx) error {
		msg, group, ok, err := remove(ctx, tx, c)
		if err != nil || !ok {
			return err
		}
		dead, err := json.Marshal(DeadLetter{ID: c.ID, Message: msg, Reason: storable(reason), Attempts: c.Attempt})
		if err != nil {
			return err
		}
		// The letter keeps the group, for a redrive to put the job back in it.
		if err := sendIn(ctx, tx, Outgoing{Queue: c.Queue + DeadLetterSuffix, Message: dead, Group: group}); err != nil {
			return err
		}
		if err := sendAll(ctx, tx, then); err != nil {
			return err
		}
		done = true
		return nil
	})
	return done, err
}

// Stats implements Queue. The depth and the age are those of queue_state (packages/db), the one
// definition of the services.
func (p *Postgres) Stats(ctx context.Context, queue string) (Stats, error) {
	q, _, err := tables(queue)
	if err != nil {
		return Stats{}, err
	}
	var s Stats
	err = p.Pool.QueryRow(ctx, `select state.ready, state.oldest_seconds::bigint, (select count(*) from (
			select from `+q+` where `+claimedBefore+` and read_ct > 0 and vt > (select clock_timestamp())
			order by `+jobGroup+`, vt limit `+strconv.Itoa(countCap)+`) as held)
		from connectors.queue_state($1, $2) as state`, queue, countCap).
		Scan(&s.Depth, &s.OldestAgeSeconds, &s.InFlight)
	if err != nil || checkWithDeadLetter(queue) != nil {
		return s, err // a queue with no room for "_dlq" has no dead-letter queue
	}
	dlq := pgx.Identifier{"pgmq", "q_" + queue + DeadLetterSuffix}.Sanitize()
	err = p.Pool.QueryRow(ctx, "select count(*) from (select from "+dlq+" limit $1) as letters", countCap).Scan(&s.DeadLettered)
	return s, err
}
