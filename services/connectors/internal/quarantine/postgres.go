package quarantine

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Postgres is the Store of the replicas: the table connectors.file_failures (packages/db).
type Postgres struct {
	Pool   *pgxpool.Pool
	Schema string // "connectors" when empty; a test sets its own
}

func (p *Postgres) table() string {
	schema := p.Schema
	if schema == "" {
		schema = "connectors"
	}
	return pgx.Identifier{schema, "file_failures"}.Sanitize()
}

// args are the columns of the key. The time is kept to the microsecond, as PostgreSQL does.
func args(k Key) []any {
	return []any{k.Endpoint, k.Name, k.Size, k.ModTime.UTC().Truncate(time.Microsecond)}
}

// Quarantined implements Store.
func (p *Postgres) Quarantined(ctx context.Context, k Key) (bool, error) {
	var q bool
	err := p.Pool.QueryRow(ctx, `SELECT quarantined_at IS NOT NULL AND released_at IS NULL
		FROM `+p.table()+` WHERE endpoint = $1 AND name = $2 AND size = $3 AND modified_at = $4`,
		args(k)...).Scan(&q)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return q, err
}

// Failed implements Store.
func (p *Postgres) Failed(ctx context.Context, k Key, code string) (int, error) {
	var n int
	err := p.Pool.QueryRow(ctx, `INSERT INTO `+p.table()+`
			(endpoint, name, size, modified_at, failures, last_code)
		VALUES ($1, $2, $3, $4, 1, $5)
		ON CONFLICT (endpoint, name, size, modified_at) DO UPDATE
			SET failures = file_failures.failures + 1, last_code = $5, last_failed_at = now()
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

// Prune forgets the failures of files not seen failing for olderThan and never set aside: a
// file that failed, then went from its source, leaves no row for ever. Files set aside stay
// until a person releases them.
func (p *Postgres) Prune(ctx context.Context, olderThan time.Duration) (int64, error) {
	tag, err := p.Pool.Exec(ctx, `DELETE FROM `+p.table()+`
		WHERE quarantined_at IS NULL AND last_failed_at < now() - make_interval(secs => $1)`, olderThan.Seconds())
	return tag.RowsAffected(), err
}
