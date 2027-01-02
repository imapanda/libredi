package quarantine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Postgres is the Store of the replicas: the table connectors.file_failures (packages/db).
type Postgres struct {
	Pool   *pgxpool.Pool
	Schema string // "connectors" when empty; a test sets its own
	// MaxRows bounds the rows of one endpoint, MaxRowsPerEndpoint when zero: Prune forgets the
	// oldest beyond it, so that a partner sending file after failing file does not fill the table.
	MaxRows int
}

// MaxRowsPerEndpoint is how many files of one endpoint the table remembers at most.
const MaxRowsPerEndpoint = 10000

func (p *Postgres) table() string {
	schema := p.Schema
	if schema == "" {
		schema = "connectors"
	}
	return pgx.Identifier{schema, "file_failures"}.Sanitize()
}

// stored is the key as the table holds it. The time is kept to the microsecond, as
// PostgreSQL does; a size a server got wrong (negative) is kept as zero.
func stored(k Key) Key {
	return Key{Endpoint: storedText(k.Endpoint, 300), Name: storedText(k.Name, 1024), Size: max(k.Size, 0),
		ModTime: k.ModTime.UTC().Truncate(time.Microsecond)}
}

// args are the columns of the key.
func args(k Key) []any {
	k = stored(k)
	return []any{k.Endpoint, k.Name, k.Size, k.ModTime}
}

// storedText is a name as the table holds it: one PostgreSQL's text cannot hold (not UTF-8,
// with a NUL), or longer than its column, is kept as "/sha256:" and its SHA-256, so that its
// failures are still counted. No file name holds a "/": none can pass for another's hash.
func storedText(name string, limit int) string {
	if utf8.ValidString(name) && !strings.ContainsRune(name, 0) && utf8.RuneCountInString(name) <= limit {
		return name
	}
	sum := sha256.Sum256([]byte(name))
	return "/sha256:" + hex.EncodeToString(sum[:])
}

// skipped says that a file is at its source and not to be offered: set aside there, and not released. One
// that was moved aside (quarantined_to) and is back was put there by someone.
const skipped = "(quarantined_at IS NOT NULL AND released_at IS NULL AND coalesce(quarantined_to, '') = '')"

// Quarantined implements Store.
func (p *Postgres) Quarantined(ctx context.Context, k Key) (bool, error) {
	var q bool
	err := p.Pool.QueryRow(ctx, `SELECT `+skipped+`
		FROM `+p.table()+` WHERE endpoint = $1 AND name = $2 AND size = $3 AND modified_at = $4`,
		args(k)...).Scan(&q)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return q, err
}

// QuarantinedOf implements Store.
func (p *Postgres) QuarantinedOf(ctx context.Context, endpoint string) (func(Key) bool, error) {
	endpoint = storedText(endpoint, 300)
	rows, err := p.Pool.Query(ctx, `SELECT name, size, modified_at FROM `+p.table()+`
		WHERE endpoint = $1 AND `+skipped, endpoint)
	if err != nil {
		return nil, err
	}
	type version struct {
		name   string
		size   int64
		micros int64
	}
	set := map[version]bool{}
	var k Key
	_, err = pgx.ForEachRow(rows, []any{&k.Name, &k.Size, &k.ModTime}, func() error {
		set[version{k.Name, k.Size, k.ModTime.UnixMicro()}] = true
		return nil
	})
	if err != nil {
		return nil, err
	}
	return func(k Key) bool {
		k = stored(k)
		return k.Endpoint == endpoint && set[version{k.Name, k.Size, k.ModTime.UnixMicro()}]
	}, nil
}

// again says that a file was set aside and is offered again.
const again = "(file_failures.released_at IS NOT NULL OR coalesce(file_failures.quarantined_to, '') <> '')"

// Failed implements Store.
func (p *Postgres) Failed(ctx context.Context, k Key, code string) (int, error) {
	var n int
	err := p.Pool.QueryRow(ctx, `INSERT INTO `+p.table()+`
			(endpoint, name, size, modified_at, failures, last_code)
		VALUES ($1, $2, $3, $4, 1, $5)
		ON CONFLICT (endpoint, name, size, modified_at) DO UPDATE
			-- Released by a person, or put back where it was moved from, then failing again: counted
			-- from scratch.
			SET failures = CASE WHEN `+again+` THEN 1 ELSE file_failures.failures + 1 END,
				quarantined_at = CASE WHEN `+again+` THEN NULL ELSE file_failures.quarantined_at END,
				quarantined_to = CASE WHEN `+again+` THEN NULL ELSE file_failures.quarantined_to END,
				released_at = NULL, last_code = $5, last_failed_at = now()
		RETURNING failures`, append(args(k), code)...).Scan(&n)
	return n, err
}

// Quarantine implements Store.
func (p *Postgres) Quarantine(ctx context.Context, k Key, code, where string) error {
	_, err := p.Pool.Exec(ctx, `INSERT INTO `+p.table()+`
			(endpoint, name, size, modified_at, failures, last_code, quarantined_at, quarantined_to)
		VALUES ($1, $2, $3, $4, 1, $5, now(), $6)
		ON CONFLICT (endpoint, name, size, modified_at) DO UPDATE
			SET last_code = $5, quarantined_at = now(), quarantined_to = $6, released_at = NULL`,
		append(args(k), code, where)...)
	return err
}

// Cleared implements Store.
func (p *Postgres) Cleared(ctx context.Context, k Key) error {
	_, err := p.Pool.Exec(ctx, `DELETE FROM `+p.table()+`
		WHERE endpoint = $1 AND name = $2 AND size = $3 AND modified_at = $4`, args(k)...)
	return err
}

// Prune forgets the failures of files not seen failing for failedFor and not set aside, the
// files set aside for quarantinedFor, and the oldest rows of an endpoint beyond MaxRows: a file
// that went from its source leaves no row for ever.
func (p *Postgres) Prune(ctx context.Context, failedFor, quarantinedFor time.Duration) (int64, error) {
	maxRows := p.MaxRows
	if maxRows <= 0 {
		maxRows = MaxRowsPerEndpoint
	}
	tag, err := p.Pool.Exec(ctx, `DELETE FROM `+p.table()+`
		WHERE (quarantined_at IS NULL AND last_failed_at < now() - make_interval(secs => $1))
			OR quarantined_at < now() - make_interval(secs => $2)`, failedFor.Seconds(), quarantinedFor.Seconds())
	if err != nil {
		return 0, err
	}
	over, err := p.Pool.Exec(ctx, `DELETE FROM `+p.table()+` t USING (
			-- The files set aside go last: plain failures make room first.
			SELECT endpoint, name, size, modified_at, row_number() OVER (PARTITION BY endpoint
				ORDER BY quarantined_at IS NOT NULL AND released_at IS NULL DESC,
					greatest(last_failed_at, quarantined_at) DESC) AS n
			FROM `+p.table()+`) old
		WHERE old.n > $1 AND (t.endpoint, t.name, t.size, t.modified_at) = (old.endpoint, old.name, old.size, old.modified_at)`,
		maxRows)
	return tag.RowsAffected() + over.RowsAffected(), err
}
