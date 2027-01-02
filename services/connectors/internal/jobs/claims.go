package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Taking jobs: the statement of packages/queue/src/claims.ts, which says why it is not
// pgmq.read (it goes through every job that is not ready) and what it takes: the jobs never
// read in turn between the groups of the queue, those read before apart, every other claim
// while there are any. A job is taken alone here: the consumer asks for as many as it has
// free slots, one claim each, so that they go to as many groups.

// groupHeader is the header pgmq names the group of a job by.
const groupHeader = "x-pgmq-group"

// The two kinds of jobs, which each have an index. read_ct does not tell them: Defer lowers it.
const (
	neverClaimed  = "last_read_at is null"
	claimedBefore = "last_read_at is not null"
)

const jobGroup = `(coalesce(headers->>'` + groupHeader + `', '') collate "C")`

// claimStatement takes $1 the lease in seconds, $2 and $3 the stretches of groups to go through
// for the jobs read before, in order (from each $2, included, to its $3, excluded), $4 and $5
// those for the others, $6 and $7 what vt is known to be above for each, $8 whether the jobs
// read before come first. Its limits are constants: pgx keeps the statement prepared, and
// PostgreSQL then plans it once for every value.
func claimStatement(table string) string {
	ready := func(kind, from, to, above string) string {
		return `select job.msg_id from unnest(` + from + `::text[], ` + to + `::text[]) as stretch(first, beyond)
			cross join lateral (
				select msg_id from ` + table + `
				where ` + kind + ` and ` + jobGroup + ` >= stretch.first and ` + jobGroup + ` < stretch.beyond
					and vt > ` + above + `::timestamptz and vt <= (select clock_timestamp())
				order by ` + jobGroup + `, vt limit 1 for update skip locked
			) as job limit 1`
	}
	return `with
		read as materialized (` + ready(claimedBefore, "$2", "$3", "$6") + `),
		fresh as materialized (` + ready(neverClaimed, "$4", "$5", "$7") + `),
		picked as materialized (
			select msg_id, true as again from read where $8::boolean or not exists (select from fresh)
			union all
			select msg_id, false as again from fresh where not $8::boolean or not exists (select from read)
		)
		update ` + table + ` as job
			set vt = clock_timestamp()
					+ make_interval(secs => $1::float8 * case when picked.again then 1 + random() else 1 end),
				read_ct = read_ct + 1,
				last_read_at = clock_timestamp()
			from picked where job.msg_id = picked.msg_id
			returning job.msg_id, job.read_ct, job.enqueued_at, job.vt, job.message,
				coalesce(job.headers->>'` + groupHeader + `', ''),
				coalesce(job.headers ? '` + committed + `', false), picked.again`
}

// beyondAll comes after every group: more of the last character there is than a name can hold.
var beyondAll = strings.Repeat("\U0010FFFF", maxGroup/4+1)

// stretches are the parts of the order of groups to go through, those after the last one served
// first, without the groups left out: PostgreSQL goes from one to the next without reading what
// is between, were it 100,000 deliveries to a server that has all it takes at once. It takes them
// in the order of the arrays, and stops at the first that has a job; to ask for that order would
// make it look at all of them, and lock a job of each.
func stretches(after string, leaveOut []string) (first, beyond []string) {
	out := slices.Clone(leaveOut)
	slices.Sort(out)
	out = slices.Compact(out)
	next := func(group string) string { return group + "\x01" } // the first name after it
	add := func(from, to string) {
		for _, group := range out {
			if group < from || group >= to {
				continue
			}
			if from < group {
				first, beyond = append(first, from), append(beyond, group)
			}
			from = next(group)
		}
		if from < to {
			first, beyond = append(first, from), append(beyond, to)
		}
	}
	add(next(after), beyondAll)
	add("", next(after))
	return first, beyond
}

// boundsStatement says where the jobs of each kind begin: the earliest vt, or now when it is
// later. It reads one index entry per group.
func boundsStatement(table string) string {
	earliest := func(kind string) string {
		return `(with recursive heads as (
			(select ` + jobGroup + ` as job_group, vt from ` + table + `
				where ` + kind + ` order by ` + jobGroup + `, vt limit 1)
			union all
			select next.job_group, next.vt from heads cross join lateral (
				select ` + jobGroup + ` as job_group, vt from ` + table + `
					where ` + kind + ` and ` + jobGroup + ` > heads.job_group
					order by ` + jobGroup + `, vt limit 1
			) as next
		) select least(min(vt), clock_timestamp()) - interval '1 microsecond' from heads)::text`
	}
	return "select " + earliest(claimedBefore) + ", " + earliest(neverClaimed)
}

const (
	unbounded = "-infinity"
	// lookForReadEvery is how often the jobs read before come first when the last look found none.
	lookForReadEvery = time.Second
	// slowClaim is how long a claim takes that goes past what is gone and cannot be removed yet,
	// as long as an old transaction runs (the dump of a backup); the next such claim comes after
	// slowClaimShare times what it took, and longestBound at most: a job that appears before
	// where the others begin waits for it.
	slowClaim      = 25 * time.Millisecond
	slowClaimShare = 20
	longestBound   = 10 * time.Second
)

// cursor is where the claims of a queue are: see Claims in packages/queue/src/claims.ts.
type cursor struct {
	table, statement      string
	readAfter, freshAfter string // the groups served last
	readAbove, freshAbove string // where the jobs begin, until boundedUntil
	boundedUntil          time.Time
	lookAgainAt           time.Time // when a slow claim may look again where the jobs begin
	lookedForReadAt       time.Time
	foundRead             bool
	readCameFirst         bool
}

// readFirst says whether the jobs read before come first at the next claim.
func (c *cursor) readFirst(now time.Time) bool {
	if c.foundRead {
		return !c.readCameFirst
	}
	return now.Sub(c.lookedForReadAt) >= lookForReadEvery
}

// answered records what a claim took: nothing, or a job of a group, read before or not.
func (c *cursor) answered(now time.Time, readFirst, took, wasRead bool, group string) {
	switch {
	case wasRead:
		c.readAfter = group
	case took:
		c.freshAfter = group
	}
	if readFirst {
		c.lookedForReadAt = now
	}
	if readFirst || wasRead {
		c.foundRead = wasRead
	}
	c.readCameFirst = readFirst
}

// queueCursor is the cursor of a queue, which one claim at a time uses.
type queueCursor struct {
	turn chan struct{} // holds a value while a claim is under way
	at   cursor
}

func (p *Postgres) cursorOf(queue string) (*queueCursor, error) {
	table, _, err := tables(queue)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cursors == nil {
		p.cursors = map[string]*queueCursor{}
	}
	if p.cursors[queue] == nil {
		p.cursors[queue] = &queueCursor{turn: make(chan struct{}, 1),
			at: cursor{table: table, statement: claimStatement(table)}}
	}
	return p.cursors[queue], nil
}

// Claim implements Queue. Each job is a claim of its own, so that the slots of a consumer are
// shared between the groups; when one fails, the jobs already taken are returned with the error.
func (p *Postgres) Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error) {
	return p.ClaimExcept(ctx, queue, limit, lease, nil)
}

// ClaimExcept implements Queue.
func (p *Postgres) ClaimExcept(ctx context.Context, queue string, limit int, lease time.Duration, leaveOut []string) ([]ClaimedJob, error) {
	c, err := p.cursorOf(queue)
	if err != nil {
		return nil, err
	}
	select {
	case c.turn <- struct{}{}:
		defer func() { <-c.turn }()
	case <-ctx.Done():
		return nil, fmt.Errorf("jobs: claim from %s: %w", queue, ctx.Err())
	}
	// One connection for them all, taken first: the wait for it is not the claim's.
	conn, err := p.Pool.Acquire(ctx)
	if err != nil {
		return nil, fmt.Errorf("jobs: claim from %s: %w", queue, err)
	}
	defer conn.Release()
	var out []ClaimedJob
	for len(out) < limit {
		job, ok, err := takeOne(ctx, conn, queue, &c.at, lease, leaveOut)
		if err != nil {
			return out, fmt.Errorf("jobs: claim from %s: %w", queue, err)
		}
		if !ok {
			break
		}
		out = append(out, job)
	}
	return out, nil
}

// takeOne takes one job. When the answer of the database is lost, the job may be taken all the
// same: it comes back when its lease ends, one attempt spent, as when a worker dies.
func takeOne(ctx context.Context, conn *pgxpool.Conn, queue string, at *cursor, lease time.Duration, leaveOut []string) (ClaimedJob, bool, error) {
	started := time.Now()
	readFirst := at.readFirst(started)
	readAbove, freshAbove := unbounded, unbounded
	bounded := started.Before(at.boundedUntil)
	if bounded {
		readAbove, freshAbove = at.readAbove, at.freshAbove
	}
	var id int64
	var msg []byte
	var again bool
	job := ClaimedJob{Claim: Claim{Queue: queue}}
	readFrom, readTo := stretches(at.readAfter, leaveOut)
	freshFrom, freshTo := stretches(at.freshAfter, leaveOut)
	err := conn.QueryRow(ctx, at.statement, seconds(lease), readFrom, readTo, freshFrom, freshTo,
		readAbove, freshAbove, readFirst).
		Scan(&id, &job.Attempt, &job.EnqueuedAt, &job.LeaseEndsAt, &msg, &job.Group, &job.Committed, &again)
	took := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return ClaimedJob{}, false, err
	}
	at.answered(started, readFirst, took, again, job.Group)
	if !bounded && time.Since(started) > slowClaim && !started.Before(at.lookAgainAt) {
		at.look(ctx, conn, started)
	}
	job.ID, job.Message = strconv.FormatInt(id, 10), msg
	return job, took, nil
}

// look finds where the jobs begin, after a slow claim that started then. The job of that claim is
// taken: a look that fails must not lose it to its lease, and is not tried again before its time.
func (c *cursor) look(ctx context.Context, conn *pgxpool.Conn, started time.Time) {
	var read, fresh string
	err := conn.QueryRow(ctx, boundsStatement(c.table)).Scan(&read, &fresh)
	now := time.Now()
	c.lookAgainAt = now.Add(min(slowClaimShare*now.Sub(started), longestBound))
	if err == nil {
		c.readAbove, c.freshAbove, c.boundedUntil = read, fresh, c.lookAgainAt
	}
}

// headers are the headers of a job of this group; nil when it has none.
func headers(group string) (*string, error) {
	if group == "" {
		return nil, nil
	}
	text, err := json.Marshal(map[string]string{groupHeader: group})
	if err != nil {
		return nil, err
	}
	return new(string(text)), nil
}

// indexes are those the claims walk, as api.prepare_queue makes them (packages/db).
func indexes(queue, table string) []string {
	name := func(suffix string) string { return pgx.Identifier{"q_" + queue + suffix}.Sanitize() }
	return []string{
		"create index if not exists " + name("_fresh_idx") + " on " + table + " (" + jobGroup + ", vt) where " + neverClaimed,
		"create index if not exists " + name("_read_idx") + " on " + table + " (" + jobGroup + ", vt) where " + claimedBefore,
		"drop index if exists pgmq." + name("_vt_idx"),
	}
}
