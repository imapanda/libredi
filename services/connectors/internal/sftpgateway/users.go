package sftpgateway

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// KnownUser is how SFTPGo last took the sweeper's calls as a user.
type KnownUser struct {
	Accepted bool
	At       time.Time
}

// KnownUsers remembers, across restarts, how SFTPGo took the sweeper's calls as each user. The
// defender of the gateway counts for 10 minutes: connectors that forgot, restarted while a partner
// is being onboarded, would be banned by their second call as that user (#646), or hold the other
// users back for fear of it.
type KnownUsers interface {
	Known(ctx context.Context) (map[string]KnownUser, error)
	// Note records that SFTPGo accepted or refused the user now.
	Note(ctx context.Context, user string, accepted bool) error
}

// PostgresUsers keeps them in connectors.file_failures, the table of what the sources of files
// fail to take (packages/db, 0023), as a file named "/user:<name>": no file name holds a "/". Its
// failures are the refusals in a row, none for a user SFTPGo accepts. They go as the others do, 30
// days after they were last noted.
type PostgresUsers struct {
	Pool   *pgxpool.Pool
	Schema string // "connectors" when empty; a test sets its own
}

const (
	usersEndpoint = "sftp-gateway"
	usersPrefix   = "/user:"
)

func (p *PostgresUsers) table() string {
	schema := p.Schema
	if schema == "" {
		schema = "connectors"
	}
	return pgx.Identifier{schema, "file_failures"}.Sanitize()
}

// Known implements KnownUsers. The ages are the database's, so that its clock and this one need
// not agree.
func (p *PostgresUsers) Known(ctx context.Context) (map[string]KnownUser, error) {
	rows, err := p.Pool.Query(ctx, `SELECT substr(name, length($2) + 1), failures = 0, extract(epoch FROM clock_timestamp() - last_failed_at)::float8
		FROM `+p.table()+` WHERE endpoint = $1 AND starts_with(name, $2)`, usersEndpoint, usersPrefix)
	if err != nil {
		return nil, err
	}
	known := map[string]KnownUser{}
	now := time.Now()
	var user string
	var accepted bool
	var age float64
	_, err = pgx.ForEachRow(rows, []any{&user, &accepted, &age}, func() error {
		known[user] = KnownUser{Accepted: accepted, At: now.Add(-time.Duration(max(age, 0) * float64(time.Second)))}
		return nil
	})
	return known, err
}

// Note implements KnownUsers.
func (p *PostgresUsers) Note(ctx context.Context, user string, accepted bool) error {
	code := "SFTPGO_USER_REFUSED"
	if accepted {
		code = "SFTPGO_USER_ACCEPTED"
	}
	_, err := p.Pool.Exec(ctx, `INSERT INTO `+p.table()+` (endpoint, name, size, modified_at, failures, last_code)
		VALUES ($1, $2, 0, 'epoch', CASE WHEN $3 THEN 0 ELSE 1 END, $4)
		ON CONFLICT (endpoint, name, size, modified_at) DO UPDATE
			SET failures = CASE WHEN $3 THEN 0 ELSE file_failures.failures + 1 END, last_code = $4, last_failed_at = clock_timestamp()`,
		usersEndpoint, usersPrefix+user, accepted, code)
	return err
}
