// Package database opens the connections of the service to PostgreSQL so that none waits for ever
// for a server that does not answer (docs/failure-modes.md), as packages/db does for the services in
// TypeScript.
//
// pgx waits as long as the context it is given: a statement made in the background (a claim, a
// heartbeat, the completion of a delivery) has none, and a server that hangs, or a network that
// drops packets without a word, would hold it, its connection and the goroutine behind it until the
// process is killed. Every connection opened here has a limit for each thing it can wait for.
package database

import (
	"context"
	"errors"
	"net"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Limits is how long the service waits for PostgreSQL.
type Limits struct {
	Connect   time.Duration // to open a connection, or to get a free one of a pool; 10 s when zero
	Statement time.Duration // for a statement, which PostgreSQL then cancels; 30 s when zero
	// Margin is what the service waits for an answer past Statement, for PostgreSQL to say itself
	// that it cancelled the statement; 5 s when zero. Only a server that does not answer at all
	// reaches it, and its connection is then closed.
	Margin time.Duration
}

func (l Limits) withDefaults() Limits {
	if l.Connect <= 0 {
		l.Connect = 10 * time.Second
	}
	if l.Statement <= 0 {
		l.Statement = 30 * time.Second
	}
	if l.Margin <= 0 {
		l.Margin = 5 * time.Second
	}
	return l
}

// keepAlive finds a peer that is gone while a connection waits, in about 25 seconds.
var keepAlive = net.KeepAliveConfig{Enable: true, Idle: 10 * time.Second, Interval: 5 * time.Second, Count: 3}

// Configure gives the connections opened with cfg their limits. The connection string may ask for a
// shorter time to connect, or for a statement_timeout of its own.
func Configure(cfg *pgx.ConnConfig, limits Limits) {
	limits = limits.withDefaults()
	if cfg.ConnectTimeout <= 0 || cfg.ConnectTimeout > limits.Connect {
		cfg.ConnectTimeout = limits.Connect
	}
	cfg.DialFunc = (&net.Dialer{Timeout: cfg.ConnectTimeout, KeepAliveConfig: keepAlive}).DialContext
	if cfg.RuntimeParams == nil {
		cfg.RuntimeParams = map[string]string{}
	}
	for name, value := range map[string]time.Duration{
		"statement_timeout": limits.Statement,
		// A replica that froze, or that the network cut off, in the middle of a transaction: its
		// session ends, and its locks with it.
		"idle_in_transaction_session_timeout": 2 * limits.Statement,
	} {
		if _, set := cfg.RuntimeParams[name]; !set {
			cfg.RuntimeParams[name] = strconv.FormatInt(value.Milliseconds(), 10)
		}
	}
	cfg.Tracer = deadlines{acquire: limits.Connect, statement: limits.Statement + limits.Margin}
}

// ErrConnectionString stands for the error of pgx, which quotes the connection string: it hides the
// password of the forms it knows only.
var ErrConnectionString = errors.New("the connection string cannot be read: write it as postgres://user:password@host:5432/database, " +
	"with the characters of the password that an address reserves as %XX")

// Open opens a pool of at most size connections, each with the limits: every one counts against
// PostgreSQL's max_connections, with those of the other services and replicas
// (docs/operations.md#connections).
func Open(ctx context.Context, dsn string, size int32, limits Limits) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, ErrConnectionString
	}
	Configure(cfg.ConnConfig, limits)
	cfg.MaxConns = size
	return pgxpool.NewWithConfig(ctx, cfg)
}

// deadlines gives each statement, and each wait for a connection of a pool, a context that ends. pgx
// hands the context its tracer returns to the rest of the call, so that no caller can forget it.
//
// It covers Query, QueryRow, Exec and the statements of a transaction; the time of a Query lasts until
// its rows are closed, so a caller reads them all before it works on them. It does not cover
// SendBatch, CopyFrom and an explicit Prepare, which have tracers of their own and which nothing uses
// here: whoever starts to adds them.
type deadlines struct{ acquire, statement time.Duration }

type cancelKey struct{}

func within(ctx context.Context, limit time.Duration) context.Context {
	ctx, cancel := context.WithTimeout(ctx, limit)
	return context.WithValue(ctx, cancelKey{}, cancel)
}

func done(ctx context.Context) {
	if cancel, ok := ctx.Value(cancelKey{}).(context.CancelFunc); ok {
		cancel()
	}
}

// TraceQueryStart implements pgx.QueryTracer.
func (d deadlines) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return within(ctx, d.statement)
}

// TraceQueryEnd implements pgx.QueryTracer.
func (d deadlines) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	done(ctx)
}

// TraceAcquireStart implements pgxpool.AcquireTracer.
func (d deadlines) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	return within(ctx, d.acquire)
}

// TraceAcquireEnd implements pgxpool.AcquireTracer.
func (d deadlines) TraceAcquireEnd(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireEndData) {
	done(ctx)
}
