package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Postgres is the Queue on pgmq (docs/jobs.md, "For the PostgreSQL implementation").
// Claims go through pgmq.read; read_ct is the attempt. Extend, Complete, Release and
// DeadLetter are statements on pgmq's own tables with read_ct in the WHERE, because
// pgmq's functions take the message id only and would not fence a holder that lost its
// lease. read_ct alone is the fence, as in @libredi/queue: every pgmq.read increments
// it under a row lock, so a holder whose lease ran out still holds the job as long as
// nobody claimed it again, and may finish it. Leases have pgmq's one-second granularity
// on claim; extensions are exact.
type Postgres struct {
	Pool *pgxpool.Pool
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

// Claim implements Queue. pgmq.read hides the jobs for whole seconds: the lease is
// rounded up. It cannot leave jobs aside, so a claim that skips some is its statement, with the
// condition.
func (p *Postgres) Claim(ctx context.Context, queue string, limit int, lease time.Duration, skip ...json.RawMessage) ([]ClaimedJob, error) {
	q, _, err := tables(queue)
	if err != nil {
		return nil, err
	}
	vt := max(1, int(math.Ceil(seconds(lease))))
	sql := "select msg_id, read_ct, enqueued_at, vt, message from pgmq.read($1::text, $2::integer, $3::integer)"
	args := []any{queue, vt, limit}
	if len(skip) > 0 {
		sql = `with next as (
				select msg_id from ` + q + `
				where vt <= clock_timestamp() and not coalesce(message @> any($3::text[]::jsonb[]), false)
				order by msg_id limit $2 for update skip locked
			), claimed as (
				update ` + q + ` job set read_ct = job.read_ct + 1, last_read_at = clock_timestamp(),
					vt = clock_timestamp() + make_interval(secs => $1)
				from next where job.msg_id = next.msg_id
				returning job.msg_id, job.read_ct, job.enqueued_at, job.vt, job.message
			) select * from claimed order by msg_id`
		args = []any{vt, limit, texts(skip)}
	}
	rows, err := p.Pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("jobs: claim from %s: %w", queue, err)
	}
	defer rows.Close()
	var out []ClaimedJob
	for rows.Next() {
		var id int64
		var j ClaimedJob
		var msg []byte
		if err := rows.Scan(&id, &j.Attempt, &j.EnqueuedAt, &j.LeaseEndsAt, &msg); err != nil {
			return nil, err
		}
		j.Queue, j.ID, j.Message = queue, strconv.FormatInt(id, 10), msg
		out = append(out, j)
	}
	return out, rows.Err()
}

// texts are JSON values as PostgreSQL takes an array of them.
func texts(values []json.RawMessage) []string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = string(v)
	}
	return out
}

func msgID(c Claim) (int64, error) {
	id, err := strconv.ParseInt(c.ID, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("jobs: bad job id %q", c.ID)
	}
	return id, nil
}

// setVT moves the end of a held claim's lease to now + d.
func (p *Postgres) setVT(ctx context.Context, c Claim, d time.Duration) (bool, error) {
	q, _, err := tables(c.Queue)
	if err != nil {
		return false, err
	}
	id, err := msgID(c)
	if err != nil {
		return false, err
	}
	tag, err := p.Pool.Exec(ctx, "update "+q+` set vt = clock_timestamp() + make_interval(secs => $3)
		where msg_id = $1 and read_ct = $2`, id, c.Attempt, seconds(d))
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

// Extend implements Queue.
func (p *Postgres) Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error) {
	return p.setVT(ctx, c, lease)
}

// Defer implements Queue: read_ct goes back to what it was before the claim.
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
		read_ct = read_ct - 1 where msg_id = $1 and read_ct = $2 and read_ct > 0`, id, c.Attempt, seconds(delay))
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

// Release implements Queue.
func (p *Postgres) Release(ctx context.Context, c Claim, delay time.Duration) (bool, error) {
	return p.setVT(ctx, c, delay)
}

// remove deletes a held claim, inside tx, and returns its message; ok is false when the
// claim is no longer held (another worker claimed the job since).
func remove(ctx context.Context, tx pgx.Tx, c Claim) (msg json.RawMessage, ok bool, err error) {
	q, _, err := tables(c.Queue)
	if err != nil {
		return nil, false, err
	}
	id, err := msgID(c)
	if err != nil {
		return nil, false, err
	}
	err = tx.QueryRow(ctx, "delete from "+q+" where msg_id = $1 and read_ct = $2 returning message", id, c.Attempt).Scan(&msg)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	return msg, err == nil, err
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
		if _, done, err = remove(ctx, tx, c); err != nil || !done {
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
	}
	return nil
}

// sendAll sends the outgoing messages inside tx, so they commit with the end of the job.
func sendAll(ctx context.Context, tx pgx.Tx, out []Outgoing) error {
	for _, o := range out {
		if _, err := tx.Exec(ctx, "select pgmq.send($1::text, $2::jsonb)", o.Queue, string(o.Message)); err != nil {
			return fmt.Errorf("jobs: send to %s: %w", o.Queue, err)
		}
	}
	return nil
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
		msg, ok, err := remove(ctx, tx, c)
		if err != nil || !ok {
			return err
		}
		dead, err := json.Marshal(DeadLetter{ID: c.ID, Message: msg, Reason: reason, Attempts: c.Attempt})
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "select pgmq.send($1::text, $2::jsonb)", c.Queue+DeadLetterSuffix, string(dead)); err != nil {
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

// Waiting implements Queue.
func (p *Postgres) Waiting(ctx context.Context, queue string) (Stats, error) {
	q, _, err := tables(queue)
	if err != nil {
		return Stats{}, err
	}
	var s Stats
	err = p.Pool.QueryRow(ctx, `select
		count(*) filter (where vt <= clock_timestamp()),
		count(*) filter (where vt > clock_timestamp() and read_ct > 0),
		coalesce(extract(epoch from clock_timestamp() - min(enqueued_at) filter (where vt <= clock_timestamp())), 0)::bigint
	from `+q).Scan(&s.Depth, &s.InFlight, &s.OldestAgeSeconds)
	return s, err
}

// Stats implements Queue.
func (p *Postgres) Stats(ctx context.Context, queue string) (Stats, error) {
	s, err := p.Waiting(ctx, queue)
	if err != nil || checkWithDeadLetter(queue) != nil {
		return s, err // a queue with no room for "_dlq" has no dead-letter queue
	}
	dlq := pgx.Identifier{"pgmq", "q_" + queue + DeadLetterSuffix}.Sanitize()
	err = p.Pool.QueryRow(ctx, "select count(*) from "+dlq).Scan(&s.DeadLettered)
	return s, err
}
