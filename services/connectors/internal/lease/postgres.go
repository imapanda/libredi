package lease

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Postgres is a Leaser shared by every replica that connects to the same database. It
// uses session-level advisory locks: no table, hence no migration.
//
// Each lease holds its own connection, opened by Acquire and closed by Release; the
// advisory lock lives exactly as long as that session. If the connection drops, the
// server ends the session and frees the lock, and the next Renew reports the lease lost.
// The TTL only paces renewals (lease.Hold renews every ttl/3); PostgreSQL itself frees a
// lock when the holder's session ends.
//
// A replica whose host dies or is cut from the network sends nothing more: the server only
// ends its session when TCP keepalives give up, after about two hours with Linux defaults,
// and the endpoint would not be polled for that long. So each lease connection sets
// keepalives on both sides: the server probes after 30 s of silence, every 10 s, and drops
// the session after 3 lost probes (about a minute); the client does the same.
//
// Session advisory locks need a direct connection to PostgreSQL, or a pooler in session
// mode: behind PgBouncer in transaction mode, the lock and the check could run on
// different server sessions.
//
// Advisory lock keys are shared by everything that uses the database: a lease key is
// hashed with the prefix "libredi.connectors.lease:" into the 64-bit key space, so other
// users of advisory locks must not pick keys at random in it. Every held lease uses one
// database connection: size max_connections for the number of endpoints polled at once.
type Postgres struct {
	Config *pgx.ConnConfig // where to connect; parse it once with pgx.ParseConfig
	// AcquireTimeout bounds the connection and the try of an Acquire, 20 s when zero: a database
	// that accepts the connection and then stays silent must not hold an endpoint's polls.
	AcquireTimeout time.Duration

	mu     sync.Mutex
	leases map[string]*pgLease // by token
}

type pgLease struct {
	mu   sync.Mutex // a pgx.Conn is not safe for concurrent use
	conn *pgx.Conn
	key  string
	lock int64
}

// Keepalives of a lease connection: a dead peer is noticed in about a minute.
var clientKeepAlive = net.KeepAliveConfig{Enable: true, Idle: 30 * time.Second, Interval: 10 * time.Second, Count: 3}

const serverKeepAlive = "set tcp_keepalives_idle = 30; set tcp_keepalives_interval = 10; set tcp_keepalives_count = 3"

// lockKey maps a lease key to an advisory lock key, stable across versions and replicas.
func lockKey(key string) int64 {
	sum := sha256.Sum256([]byte("libredi.connectors.lease:" + key))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

// Acquire implements Leaser. It opens a connection and tries the lock without waiting.
func (p *Postgres) Acquire(ctx context.Context, key, owner string, _ time.Duration) (bool, error) {
	if l := p.lease(owner); l != nil {
		if l.key != key {
			return false, fmt.Errorf("lease: token %s already holds %s", owner, l.key)
		}
		return p.Renew(ctx, key, owner, 0)
	}
	ctx, cancel := context.WithTimeout(ctx, cmp.Or(p.AcquireTimeout, 20*time.Second))
	defer cancel()
	cfg := p.Config.Copy()
	cfg.DialFunc = (&net.Dialer{Timeout: 10 * time.Second, KeepAliveConfig: clientKeepAlive}).DialContext
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return false, fmt.Errorf("lease: connect: %w", err)
	}
	if _, err := conn.Exec(ctx, serverKeepAlive); err != nil {
		_ = conn.Close(context.WithoutCancel(ctx))
		return false, fmt.Errorf("lease: set keepalives: %w", err)
	}
	lock := lockKey(key)
	var got bool
	if err := conn.QueryRow(ctx, "select pg_try_advisory_lock($1)", lock).Scan(&got); err != nil || !got {
		_ = conn.Close(context.WithoutCancel(ctx))
		return false, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.leases == nil {
		p.leases = make(map[string]*pgLease)
	}
	p.leases[owner] = &pgLease{conn: conn, key: key, lock: lock}
	return true, nil
}

func (p *Postgres) lease(token string) *pgLease {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.leases[token]
}

// Renew implements Leaser: it checks that the connection is alive and that its session
// still holds the lock. A broken connection means the lease is lost; the connection is
// then closed and forgotten.
func (p *Postgres) Renew(ctx context.Context, key, owner string, _ time.Duration) (bool, error) {
	l := p.lease(owner)
	if l == nil || l.key != key {
		return false, nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.conn == nil {
		return false, nil
	}
	var held bool
	err := l.conn.QueryRow(ctx, `select exists (
		select 1 from pg_locks
		where locktype = 'advisory' and pid = pg_backend_pid() and granted
			and classid = $1::bigint::oid and objid = $2::bigint::oid and objsubid = 1)`,
		int64(uint64(l.lock)>>32), int64(uint32(l.lock))).Scan(&held)
	if err != nil && ctx.Err() != nil {
		return false, err // our deadline, not the connection: let Hold decide
	}
	if err != nil || !held {
		_ = l.conn.Close(context.WithoutCancel(ctx))
		l.conn = nil
		return false, nil
	}
	return true, nil
}

// Release implements Leaser: it unlocks and closes the lease's connection. Closing alone
// would free the lock too; unlocking first frees it at once even if the close is slow.
func (p *Postgres) Release(ctx context.Context, key, owner string) error {
	p.mu.Lock()
	l := p.leases[owner]
	if l == nil || l.key != key {
		p.mu.Unlock()
		return nil
	}
	delete(p.leases, owner)
	p.mu.Unlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.conn == nil {
		return nil
	}
	_, err := l.conn.Exec(ctx, "select pg_advisory_unlock($1)", l.lock)
	closeErr := l.conn.Close(context.WithoutCancel(ctx))
	l.conn = nil
	return errors.Join(err, closeErr)
}
