// Package jobs takes jobs from pgmq queues for the connectors service, with the semantics
// of the TypeScript @libredi/jobs package (docs/jobs.md): a claimed job is hidden for a
// lease and shows again if nobody finishes it; the attempt (pgmq's read_ct) fences every
// later statement, so a holder that lost its lease changes nothing; failures are retried
// with backoff, then dead-lettered; a stopping consumer gives its jobs back.
//
// Delivery is at least once: a handler must be safe to run twice, or call NoReturn before the step
// that is not.
package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// Claim names one claim of a job. Attempt is the number of times the job was claimed,
// this one included; it fences the claim.
type Claim struct {
	Queue   string
	ID      string
	Attempt int
}

// ClaimedJob is a job held under a lease.
type ClaimedJob struct {
	Claim
	Message     json.RawMessage // the job envelope (contracts/jobs/job-envelope.schema.json)
	Group       string          // whose job it is, see Outgoing.Group; empty for none
	EnqueuedAt  time.Time
	LeaseEndsAt time.Time
	// Committed says that an earlier claim called Commit and did not end the job, nor give it back:
	// what it was doing may be done.
	Committed bool
}

// Stats describes a queue, at a cost that does not depend on what it holds.
type Stats struct {
	Depth    int64 // jobs ready to be claimed now: exact below countCap, then an estimate
	InFlight int64 // jobs claimed whose lease has not run out, countCap at most
	// OldestAgeSeconds is how long the job that has been ready the longest has waited to be claimed;
	// 0 when none is ready. Since it was ready, not since it was sent: a job tried again every few
	// minutes while a partner's server is down is old, and waits for nobody.
	OldestAgeSeconds int64
	DeadLettered     int64 // jobs given up on, countCap at most
}

// countCap is where the counts of Stats stop, as in @libredi/queue.
const countCap = 10_000

// Outgoing is a message sent together with the end of a job: in the same transaction as
// Complete or DeadLetter, so it is sent exactly when the job ends, never lost and never
// sent twice (for example the result of a delivery, for the worker).
type Outgoing struct {
	Queue   string
	Message json.RawMessage
	// Group says whose it is (a partner, an endpoint): the groups of a queue are served in turn,
	// so that one with many jobs waiting does not hold back the others. Empty for none.
	Group string
}

// maxGroup is the longest Group in bytes, as in @libredi/queue: an index holds it.
const maxGroup = 200

// maxReason is the longest reason kept with a dead letter, in characters (ADR 14).
const maxReason = 2000

// storable is the reason of a dead letter as jsonb takes it: the text of an error can quote what a
// file or a server holds, of any length, and jsonb refuses U+0000 and what is not UTF-8.
func storable(reason string) string {
	reason = strings.ReplaceAll(strings.ToValidUTF8(reason, "\uFFFD"), "\x00", "\uFFFD")
	if kept := []rune(reason); len(kept) > maxReason {
		reason = string(kept[:maxReason-1]) + "…"
	}
	return reason
}

// Queue is the port the consumer takes jobs through. Extend, Commit, Complete, Release, Defer and
// DeadLetter report false when the claim is no longer the current one.
type Queue interface {
	Send(ctx context.Context, queue string, message json.RawMessage, delay time.Duration) (string, error)
	// Claim takes up to limit jobs, in turn between their groups, and by turns those claimed
	// before (a retry that is due, a job whose worker died) and the others. Jobs returned with an
	// error are taken all the same: they are the caller's to run.
	Claim(ctx context.Context, queue string, limit int, lease time.Duration) ([]ClaimedJob, error)
	// ClaimExcept is Claim without the jobs of some groups, which stay as they are: those whose
	// server has all the deliveries it takes at once.
	ClaimExcept(ctx context.Context, queue string, limit int, lease time.Duration, leaveOut []string) ([]ClaimedJob, error)
	Extend(ctx context.Context, c Claim, lease time.Duration) (bool, error)
	// Commit is Extend, and marks the job: its holder is about to do what must not be done twice. The
	// mark goes with Release and Defer, whose caller knows that it was not done.
	Commit(ctx context.Context, c Claim, lease time.Duration) (bool, error)
	Complete(ctx context.Context, c Claim, then ...Outgoing) (bool, error)
	Release(ctx context.Context, c Claim, delay time.Duration) (bool, error)
	// Defer gives the job back for delay as if this claim had not happened: the attempt is
	// not counted. For a job its handler could not start (its endpoint busy), which must not
	// run out of attempts while it waits. The next claim has the same attempt as this one: the
	// claim must not be used after Defer (the consumer stops its heartbeat, and waits for it,
	// before). So the fence is weaker after a Defer: a holder whose lease ran out before another
	// claim was deferred matches again, until the job is claimed once more. Its late Complete,
	// Release, DeadLetter or Extend is what it would have done had it kept its lease (Complete
	// comes after the delivery), so the job still ends once.
	Defer(ctx context.Context, c Claim, delay time.Duration) (bool, error)
	DeadLetter(ctx context.Context, c Claim, reason string, then ...Outgoing) (bool, error)
	Stats(ctx context.Context, queue string) (Stats, error)
}

// DeadLetterSuffix names the dead-letter queue of a queue: "<queue>_dlq".
const DeadLetterSuffix = "_dlq"

// DeadLetter is the message sent to "<queue>_dlq" when a job is given up on.
type DeadLetter struct {
	ID       string          `json:"id"`
	Message  json.RawMessage `json:"message"`
	Reason   string          `json:"reason"`
	Attempts int             `json:"attempts"`
}

// queueName is the rule of @libredi/queue: at most 41 characters, so that "<name>_dlq"
// fits in pgmq's 47; the dead-letter queue of a queue is a valid name too.
var queueName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,40}(_dlq)?$`)

// ErrInvalidQueue rejects a queue name that could not safely name pgmq's tables.
var ErrInvalidQueue = errors.New("jobs: invalid queue name")

// CheckQueue accepts lower-case names of letters, digits and underscores of at most 41
// characters, as @libredi/queue does, and their dead-letter queues.
func CheckQueue(name string) error {
	if !queueName.MatchString(name) {
		return fmt.Errorf("%w: %q", ErrInvalidQueue, name)
	}
	return nil
}

// checkWithDeadLetter refuses a dead-letter queue as a queue whose jobs may be
// dead-lettered: "<name>_dlq_dlq" would not fit, and letters are not jobs.
func checkWithDeadLetter(name string) error {
	if err := CheckQueue(name); err != nil {
		return err
	}
	if strings.HasSuffix(name, DeadLetterSuffix) {
		return fmt.Errorf("%w: %q is a dead-letter queue", ErrInvalidQueue, name)
	}
	return nil
}
