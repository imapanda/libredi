package lease

import (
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
// A replica holds all its leases in one session, on one connection of its own, whatever the
// number of its endpoints: a connection each would pass PostgreSQL's max_connections with a few
// hundred endpoints, and take them from the other services. The advisory locks live exactly as
// long as that session. If the connection drops, the
// server ends the session and frees the locks, and the next Renew of each lease reports it lost.
// The TTL only paces renewals (lease.Hold renews every ttl/3); PostgreSQL itself frees a
// lock when the holder's session ends.
//
// A replica whose host dies or is cut from the network sends nothing more: the server only
// ends its session when TCP keepalives give up, after about two hours with Linux defaults,
// and the endpoints would not be polled for that long. So the connection sets
// keepalives on both sides: the server probes after 30 s of silence, every 10 s, and drops
// the session after 3 lost probes (about a minute); the client does the same.
//
// Session advisory locks need a direct connection to PostgreSQL, or a pooler in session
// mode: behind PgBouncer in transaction mode, the lock and the check could run on
// different server sessions.
//
// Advisory lock keys are shared by everything that uses the database: a lease key is
// hashed with the prefix "libredi.connectors.lease:" into the 64-bit key space, so other
// users of advisory locks must not pick keys at random in it.
type Postgres struct {
	Config *pgx.ConnConfig // where to connect; parse it once with pgx.ParseConfig

	mu     sync.Mutex
	leases map[string]*pgLease // by token
	locks  map[int64]string    // the token that holds each lock: a session may take its own lock twice
	// turn is held by the one call that uses the session: a pgx.Conn is not safe for concurrent use.
	turn    chan struct{}
	session *pgSession
}

// pgSession is a connection of the leases. Its locks go with it.
type pgSession struct{ conn *pgx.Conn }

type pgLease struct {
	session *pgSession
	key     string
	lock    int64
}

// Keepalives of the connection: a dead peer is noticed in about a minute.
var clientKeepAlive = net.KeepAliveConfig{Enable: true, Idle: 30 * time.Second, Interval: 10 * time.Second, Count: 3}

const serverKeepAlive = "set tcp_keepalives_idle = 30; set tcp_keepalives_interval = 10; set tcp_keepalives_count = 3"

// statementTimeout bounds one statement of the session: a database that does not answer for that
// long ends the session, and the leases, rather than hold them all behind one call.
const statementTimeout = 10 * time.Second

// lockKey maps a lease key to an advisory lock key, stable across versions and replicas.
func lockKey(key string) int64 {
	sum := sha256.Sum256([]byte("libredi.connectors.lease:" + key))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

// use runs do on the session, in its turn. open connects when there is no session. do has a context
// of its own: the caller's, cancelled in the middle of a statement, would end the connection, and
// with it the leases of every other endpoint. An error of do ends the session.
func (p *Postgres) use(ctx context.Context, open bool, do func(ctx context.Context, s *pgSession) error) error {
	p.mu.Lock()
	if p.turn == nil {
		p.turn = make(chan struct{}, 1)
	}
	turn := p.turn
	p.mu.Unlock()
	select {
	case turn <- struct{}{}:
		defer func() { <-turn }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if p.session == nil {
		if !open {
			return nil
		}
		s, err := p.connect(ctx)
		if err != nil {
			return err
		}
		p.session = s
	}
	doCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), statementTimeout)
	defer cancel()
	err := do(doCtx, p.session)
	if err != nil {
		p.end(doCtx)
	}
	return err
}

// end closes the session and forgets its leases. The caller has the turn.
func (p *Postgres) end(ctx context.Context) {
	s := p.session
	p.session = nil
	_ = s.conn.Close(ctx)
	p.mu.Lock()
	defer p.mu.Unlock()
	for token, l := range p.leases {
		if l.session == s {
			p.forget(token, l)
		}
	}
}

// forget drops a lease. The caller holds p.mu.
func (p *Postgres) forget(token string, l *pgLease) {
	delete(p.leases, token)
	if p.locks[l.lock] == token {
		delete(p.locks, l.lock)
	}
}

func (p *Postgres) connect(ctx context.Context) (*pgSession, error) {
	cfg := p.Config.Copy()
	cfg.DialFunc = (&net.Dialer{Timeout: 10 * time.Second, KeepAliveConfig: clientKeepAlive}).DialContext
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("lease: connect: %w", err)
	}
	if _, err := conn.Exec(ctx, serverKeepAlive); err != nil {
		_ = conn.Close(context.WithoutCancel(ctx))
		return nil, fmt.Errorf("lease: set keepalives: %w", err)
	}
	return &pgSession{conn}, nil
}

// Acquire implements Leaser: it tries the lock without waiting for its holder. A connection that
// broke while it was idle is replaced once.
func (p *Postgres) Acquire(ctx context.Context, key, owner string, _ time.Duration) (bool, error) {
	if l := p.lease(owner); l != nil {
		if l.key != key {
			return false, fmt.Errorf("lease: token %s already holds %s", owner, l.key)
		}
		return p.Renew(ctx, key, owner, 0)
	}
	lock := lockKey(key)
	// Taken here first: PostgreSQL would give the lock again to the session that has it.
	p.mu.Lock()
	if _, taken := p.locks[lock]; taken {
		p.mu.Unlock()
		return false, nil
	}
	if p.locks == nil {
		p.locks, p.leases = map[int64]string{}, map[string]*pgLease{}
	}
	p.locks[lock] = owner
	p.mu.Unlock()
	var got bool
	try := func(ctx context.Context, s *pgSession) error {
		if err := s.conn.QueryRow(ctx, "select pg_try_advisory_lock($1)", lock).Scan(&got); err != nil {
			return err
		}
		if got {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.leases[owner] = &pgLease{session: s, key: key, lock: lock}
		}
		return nil
	}
	err := p.use(ctx, true, try)
	if err != nil && ctx.Err() == nil {
		got = false
		err = p.use(ctx, true, try)
	}
	if err != nil || !got {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.locks[lock] == owner {
			delete(p.locks, lock)
		}
		return false, err
	}
	return true, nil
}

func (p *Postgres) lease(token string) *pgLease {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.leases[token]
}

// Renew implements Leaser: it checks that the session that took the lock is alive and
// still holds it. A broken connection means every lease of the session is lost.
func (p *Postgres) Renew(ctx context.Context, key, owner string, _ time.Duration) (bool, error) {
	if l := p.lease(owner); l == nil || l.key != key {
		return false, nil
	}
	held := false
	err := p.use(ctx, false, func(ctx context.Context, s *pgSession) error {
		l := p.lease(owner) // looked at again in our turn: the session may have ended meanwhile
		if l == nil || l.session != s {
			return nil
		}
		return s.conn.QueryRow(ctx, `select exists (
			select 1 from pg_locks
			where locktype = 'advisory' and pid = pg_backend_pid() and granted
				and classid = $1::bigint::oid and objid = $2::bigint::oid and objsubid = 1)`,
			int64(uint64(l.lock)>>32), int64(uint32(l.lock))).Scan(&held)
	})
	if err != nil && ctx.Err() != nil {
		return false, err // our deadline, not the connection: let Hold decide
	}
	if err != nil || !held {
		p.mu.Lock()
		defer p.mu.Unlock()
		if l := p.leases[owner]; l != nil {
			p.forget(owner, l)
		}
		return false, nil
	}
	return true, nil
}

// releaseTimeout is how long Release waits for its turn, each turn being statementTimeout at most
// and the first one that passes it ending the session.
const releaseTimeout = 3 * statementTimeout

// Release implements Leaser. The connection stays, for the next lease. It does not end with ctx: a
// lock left behind would stay with the session, and no replica would poll its endpoint. A lock that
// cannot be freed ends the session, which frees it.
func (p *Postgres) Release(ctx context.Context, key, owner string) error {
	l := p.lease(owner)
	if l == nil || l.key != key {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), releaseTimeout)
	defer cancel()
	err := p.use(ctx, false, func(ctx context.Context, s *pgSession) error {
		if l.session != s {
			return nil // gone with its session
		}
		var freed bool
		if err := s.conn.QueryRow(ctx, "select pg_advisory_unlock($1)", l.lock).Scan(&freed); err != nil {
			return err
		}
		if !freed {
			return errors.New("lease: the session did not hold the lock")
		}
		return nil
	})
	if err != nil && p.lease(owner) != nil {
		// It never had its turn: the connection is cut under whoever has it.
		_ = l.session.conn.PgConn().Conn().Close()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if l := p.leases[owner]; l != nil {
		p.forget(owner, l)
	}
	return err
}

// Close ends the session, and with it the leases still held.
func (p *Postgres) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = p.use(ctx, false, func(context.Context, *pgSession) error { return errClosed })
}

var errClosed = errors.New("lease: closed")
