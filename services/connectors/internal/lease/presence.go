package lease

import (
	"context"
	"fmt"
	"slices"
	"sync"

	"github.com/jackc/pgx/v5"
)

// Presence says to every replica of a database what this one is there to do, and whether any is
// there for something else: a shared advisory lock for each name, on the connection of the leases.
// PostgreSQL frees the locks when that connection ends, so a replica that dies is not there any more.
type Presence struct {
	Leases *Postgres

	mu   sync.Mutex
	on   *pgx.Conn       // the connection that holds the locks
	held map[string]bool // the names they are for
}

// Announce says that this replica is there for names, and for nothing else, until it says otherwise
// or the connection of the leases ends: call it again every so often, as that one may have been
// replaced.
func (p *Presence) Announce(ctx context.Context, names ...string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	err := p.Leases.session(ctx, true, func(ctx context.Context, conn *pgx.Conn) error {
		if conn != p.on {
			p.on, p.held = conn, map[string]bool{}
		}
		if _, err := conn.Exec(ctx, "select 1"); err != nil {
			return err // broken since its last statement: session calls again with another
		}
		set := func(statement, name string, held bool) error {
			if _, err := conn.Exec(ctx, statement, lockKey("present:"+name)); err != nil {
				return err
			}
			p.held[name] = held
			return nil
		}
		for name, held := range p.held {
			if held && !slices.Contains(names, name) {
				if err := set("select pg_advisory_unlock_shared($1)", name, false); err != nil {
					return err
				}
			}
		}
		for _, name := range names {
			if !p.held[name] { // taken once: a session holds its lock as many times as it took it
				if err := set("select pg_advisory_lock_shared($1)", name, true); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("lease: announce: %w", err)
	}
	return nil
}

// Present reports whether a replica is there for name, this one included.
func (p *Presence) Present(ctx context.Context, name string) (bool, error) {
	lock, there := uint64(lockKey("present:"+name)), false
	err := p.Leases.session(ctx, true, func(ctx context.Context, conn *pgx.Conn) error {
		return conn.QueryRow(ctx, `select exists (select 1 from pg_locks
			where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
				and classid = $1::bigint::oid and objid = $2::bigint::oid and objsubid = 1 and granted)`,
			int64(lock>>32), int64(uint32(lock))).Scan(&there)
	})
	if err != nil {
		return false, fmt.Errorf("lease: who is there: %w", err)
	}
	return there, nil
}
