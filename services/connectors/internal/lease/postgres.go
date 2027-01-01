package lease

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Postgres is a Leaser shared by every replica that connects to the same database. It uses
// session-level advisory locks, all on one connection of the replica: a replica that polls 500
// partners at once holds one connection, not 500. When the work under a key is due again is in the
// table connectors.turns (migration of the same name).
//
// An advisory lock of a session lives until it is freed, or its session ends. When the connection drops, or the process
// dies, the server ends the session and frees every lock of the replica at once, and the next
// Renew of each reports its lease lost. The TTL only paces renewals (Hold renews every ttl/3);
// PostgreSQL itself frees a lock when the holder's session ends.
//
// A replica whose host dies or is cut from the network sends nothing more: the server only
// ends its session when TCP keepalives give up, after about two hours with Linux defaults,
// and its endpoints would not be polled for that long. So the connection sets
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
	Schema string          // the schema of the table turns; connectors when empty
	// AcquireTimeout bounds the connection and each statement, 10 s when zero: a database that
	// stays silent for that long has lost its leases, and must not hold the polls.
	AcquireTimeout time.Duration

	once sync.Once
	// busy is a lock a caller can stop waiting for: who put a token in it uses the session.
	busy chan struct{}
	// The replica's session, guarded by busy; nil until the first Acquire, or once it is lost.
	conn     *pgx.Conn
	refused  error // why the last connection failed, for connectRetry after refusedAt
	failedAt time.Time

	mu     sync.Mutex
	leases map[string]*pgLease // by key
	owed   []*pgLease          // released, their locks not freed yet
}

type pgLease struct {
	conn  *pgx.Conn // the session that holds the lock
	token string
	lock  int64
}

// Keepalives of the lease connection: a dead peer is noticed in about a minute.
var clientKeepAlive = net.KeepAliveConfig{Enable: true, Idle: 30 * time.Second, Interval: 10 * time.Second, Count: 3}

const serverKeepAlive = "set tcp_keepalives_idle = 30; set tcp_keepalives_interval = 10; set tcp_keepalives_count = 3"

// connectRetry is how long a failed connection answers for the others: hundreds of pollers that
// find the database down do not each wait for a connection in turn.
const connectRetry = time.Second

func (p *Postgres) timeout() time.Duration { return cmp.Or(p.AcquireTimeout, 10*time.Second) }

// errNoSession means that the session a lease was held on is gone.
var errNoSession = errors.New("lease: the connection is lost")

// lockKey maps a lease key to an advisory lock key, stable across versions and replicas.
func lockKey(key string) int64 {
	sum := sha256.Sum256([]byte("libredi.connectors.lease:" + key))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

// maxKey is the longest key the table turns takes as it is.
const maxKey = 500

// rowKey is the key of a lease in the table turns: itself, or its hash when the column cannot
// hold it (a long folder, a name that is not text).
func rowKey(key string) string {
	if len(key) <= maxKey && utf8.ValidString(key) && !strings.ContainsRune(key, 0) {
		return key
	}
	sum := sha256.Sum256([]byte(key))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func (p *Postgres) table() string {
	return pgx.Identifier{cmp.Or(p.Schema, "connectors"), "turns"}.Sanitize()
}

// session runs fn with the replica's session, one caller at a time; it opens the session when
// there is none and open says so. ctx only bounds the wait for the turn: pgx closes a connection
// whose statement is cancelled, and one caller that gives up would lose the leases of all.
//
// A connection that PostgreSQL ended while nobody used it is only found by the next statement: with
// open, fn then runs once more, on a new one, rather than fail a poll for a restart of the database.
// Not after a database that stayed silent: the other pollers wait for their turn.
func (p *Postgres) session(ctx context.Context, open bool, fn func(ctx context.Context, conn *pgx.Conn) error) error {
	p.once.Do(func() { p.busy = make(chan struct{}, 1) })
	select {
	case p.busy <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-p.busy }()
	used := p.conn != nil && !p.conn.IsClosed()
	err := p.run(ctx, open, fn)
	if err != nil && open && used && p.conn.IsClosed() && !errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
		err = p.run(ctx, open, fn)
	}
	return err
}

// run runs fn once; the caller holds busy.
func (p *Postgres) run(ctx context.Context, open bool, fn func(ctx context.Context, conn *pgx.Conn) error) error {
	if p.conn != nil && p.conn.IsClosed() {
		p.conn = nil
	}
	bounded, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.timeout())
	defer cancel()
	if p.conn == nil {
		if !open {
			return errNoSession
		}
		if p.refused != nil && time.Since(p.failedAt) < connectRetry {
			return p.refused
		}
		conn, err := p.connect(bounded)
		if err != nil {
			p.refused, p.failedAt = err, time.Now()
			return err
		}
		p.conn, p.refused = conn, nil
	}
	p.freeOwed(bounded)
	return fn(bounded, p.conn)
}

// freeOwed frees, on the session, the locks a release could not. A lock nobody knows of would keep
// its key from every replica for as long as this one lives.
func (p *Postgres) freeOwed(ctx context.Context) {
	p.mu.Lock()
	owed := p.owed
	p.owed = nil
	p.mu.Unlock()
	for _, l := range owed {
		if l.conn == p.conn && unlock(ctx, p.conn, l.lock) != nil {
			p.owe(l)
		} // the others went with their session
	}
}

func (p *Postgres) owe(l *pgLease) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.owed = append(p.owed, l)
}

func (p *Postgres) connect(ctx context.Context) (*pgx.Conn, error) {
	cfg := p.Config.Copy()
	cfg.DialFunc = (&net.Dialer{KeepAliveConfig: clientKeepAlive}).DialContext
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("lease: connect: %w", err)
	}
	if _, err := conn.Exec(ctx, serverKeepAlive); err != nil {
		_ = conn.Close(ctx)
		return nil, fmt.Errorf("lease: set keepalives: %w", err)
	}
	return conn, nil
}

// lease returns the lease token holds on key, or nil.
func (p *Postgres) lease(key, token string) *pgLease {
	p.mu.Lock()
	defer p.mu.Unlock()
	if l := p.leases[key]; l != nil && l.token == token {
		return l
	}
	return nil
}

func (p *Postgres) forget(key string, l *pgLease) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.leases[key] == l {
		delete(p.leases, key)
	}
}

// Acquire implements Leaser. It tries the lock without waiting.
func (p *Postgres) Acquire(ctx context.Context, key, owner string, _ time.Duration) (bool, error) {
	if p.lease(key, owner) != nil {
		return p.Renew(ctx, key, owner, 0)
	}
	got := false
	err := p.session(ctx, true, func(ctx context.Context, conn *pgx.Conn) error {
		got = false
		p.mu.Lock()
		mine := p.leases[key]
		p.mu.Unlock()
		if mine != nil && mine.conn == conn {
			return nil // held by another call of this replica: PostgreSQL would grant it again
		}
		lock := lockKey(key)
		if err := conn.QueryRow(ctx, "select pg_try_advisory_lock($1)", lock).Scan(&got); err != nil || !got {
			return err
		}
		// A statement of its own, after the lock: it sees what the last holder wrote before it
		// released it.
		due, err := p.dueIn(ctx, conn, key, replicaOf(owner))
		if err != nil || due > 0 {
			got = false
			if unlockErr := unlock(ctx, conn, lock); unlockErr != nil {
				p.owe(&pgLease{conn: conn, lock: lock})
				return errors.Join(err, unlockErr)
			}
			return err
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.leases == nil {
			p.leases = make(map[string]*pgLease)
		}
		p.leases[key] = &pgLease{conn: conn, token: owner, lock: lock}
		return nil
	})
	if err != nil {
		return false, err
	}
	return got, nil
}

// unlock frees a lock of the session.
func unlock(ctx context.Context, conn *pgx.Conn, lock int64) error {
	_, err := conn.Exec(ctx, "select pg_advisory_unlock($1)", lock)
	return err
}

// held runs fn on the session that holds l, or reports errNoSession when that one is gone.
func (p *Postgres) held(ctx context.Context, l *pgLease, fn func(ctx context.Context, conn *pgx.Conn) error) error {
	return p.session(ctx, false, func(ctx context.Context, conn *pgx.Conn) error {
		if conn != l.conn {
			return errNoSession // a new session: the lock went with the one before
		}
		err := fn(ctx, conn)
		if err != nil && conn.IsClosed() {
			return errNoSession
		}
		return err
	})
}

// Renew implements Leaser: the lease is held as long as its session lives, so it asks the session.
// A broken connection, or another one in its place, means the lease is lost.
func (p *Postgres) Renew(ctx context.Context, key, owner string, _ time.Duration) (bool, error) {
	l := p.lease(key, owner)
	if l == nil {
		return false, nil
	}
	err := p.held(ctx, l, func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "select 1")
		return err
	})
	if errors.Is(err, errNoSession) {
		p.forget(key, l)
		return false, nil
	}
	return err == nil, err // an error: our deadline, or a statement that failed; Hold decides
}

// Release implements Leaser. When the session is busy for all of ctx, or does not answer, the lock
// is freed at its next use rather than now: closing the session would free it too, with every
// other lease of the replica.
func (p *Postgres) Release(ctx context.Context, key, owner string) error {
	l := p.lease(key, owner)
	if l == nil {
		return nil
	}
	defer p.forget(key, l)
	err := p.held(ctx, l, func(ctx context.Context, conn *pgx.Conn) error { return unlock(ctx, conn, l.lock) })
	if errors.Is(err, errNoSession) {
		return nil // the lock went with its session
	}
	if err != nil {
		p.owe(l)
	}
	return err
}

// Rest implements Leaser.
func (p *Postgres) Rest(ctx context.Context, key, owner string, wait time.Duration) error {
	l := p.lease(key, owner)
	if l == nil {
		return nil
	}
	err := p.held(ctx, l, func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "insert into "+p.table()+` as t (key, replica, ran_at, next_at, open_at)
			values ($1, $2, clock_timestamp(), clock_timestamp() + make_interval(secs => $3), clock_timestamp() + make_interval(secs => $4))
			on conflict (key) do update set replica = excluded.replica, ran_at = excluded.ran_at,
				next_at = excluded.next_at, open_at = excluded.open_at`,
			rowKey(key), replicaOf(owner), wait.Seconds(), (wait + headStart(wait)).Seconds())
		return err
	})
	if errors.Is(err, errNoSession) {
		return nil // the lease is lost: another replica may be at work already
	}
	return err
}

// DueIn implements Leaser.
func (p *Postgres) DueIn(ctx context.Context, key, replica string) (time.Duration, error) {
	var due time.Duration
	err := p.session(ctx, true, func(ctx context.Context, conn *pgx.Conn) error {
		var err error
		due, err = p.dueIn(ctx, conn, key, replica)
		return err
	})
	return due, err
}

// Hasten implements Leaser.
func (p *Postgres) Hasten(ctx context.Context, key string, most time.Duration) error {
	return p.session(ctx, true, func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "update "+p.table()+` set next_at = clock_timestamp() + make_interval(secs => $2),
				open_at = clock_timestamp() + make_interval(secs => $3)
			where key = $1 and next_at > clock_timestamp() + make_interval(secs => $2)`,
			rowKey(key), most.Seconds(), (most + headStart(most)).Seconds())
		return err
	})
}

// dueIn reads, by the clock of the database, how long the work under key still rests for replica:
// not at all when that clock was set back since the last turn, or every source would wait for it.
func (p *Postgres) dueIn(ctx context.Context, conn *pgx.Conn, key, replica string) (time.Duration, error) {
	var seconds float64
	err := conn.QueryRow(ctx, `select case when clock_timestamp() < ran_at then 0 else extract(epoch from
			case when replica = $2 then next_at else open_at end - clock_timestamp()) end::float8
		from `+p.table()+" where key = $1", rowKey(key), replica).Scan(&seconds)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("lease: when %s is due: %w", key, err)
	}
	return time.Duration(seconds * float64(time.Second)), nil
}

// Close ends the session, and with it the leases still held.
func (p *Postgres) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*p.timeout())
	defer cancel()
	_ = p.session(ctx, false, func(ctx context.Context, conn *pgx.Conn) error { return conn.Close(ctx) })
}
