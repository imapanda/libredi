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
	return []any{k.Endpoint, storedName(k.Name), k.Size, k.ModTime.UTC().Truncate(time.Microsecond)}
}

// storedName is the name as the table holds it: a name PostgreSQL's text cannot hold (not
// UTF-8, with a NUL), or longer than the column, is kept as its SHA-256, so that its failures
// are still counted.
func storedName(name string) string {
	if utf8.ValidString(name) && !strings.ContainsRune(name, 0) && utf8.RuneCountInString(name) <= 1024 {
		return name
	}
	sum := sha256.Sum256([]byte(name))
	return "sha256:" + hex.EncodeToString(sum[:])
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
			-- Released by a person, then failing again: counted from scratch.
			SET failures = CASE WHEN file_failures.released_at IS NULL THEN file_failures.failures + 1 ELSE 1 END,
				quarantined_at = CASE WHEN file_failures.released_at IS NULL THEN file_failures.quarantined_at END,
				quarantined_to = CASE WHEN file_failures.released_at IS NULL THEN file_failures.quarantined_to END,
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

// Prune forgets the failures of files not seen failing for failedFor and not set aside, and the
// files set aside for quarantinedFor: a file that went from its source leaves no row for ever.
func (p *Postgres) Prune(ctx context.Context, failedFor, quarantinedFor time.Duration) (int64, error) {
	tag, err := p.Pool.Exec(ctx, `DELETE FROM `+p.table()+`
		WHERE (quarantined_at IS NULL AND last_failed_at < now() - make_interval(secs => $1))
			OR quarantined_at < now() - make_interval(secs => $2)`, failedFor.Seconds(), quarantinedFor.Seconds())
	return tag.RowsAffected(), err
}
