// Package startup waits for what the service needs as it starts, instead of stopping and being
// started again until it is there. It is waitFor of @libredi/service-kit.
package startup

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"math/rand/v2"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/imapanda/libredi/services/connectors/internal/database"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

const (
	firstWait   = 250 * time.Millisecond
	longestWait = 10 * time.Second
	sayAgain    = 30 * time.Second // how often a wait that goes on is said again
	giveUpAfter = 5 * time.Minute
)

// Wait says what to wait for. What, MayPass and Log are required.
type Wait struct {
	What    string           // as the log names it: "database"
	MayPass func(error) bool // whether an error may pass by itself; any other ends the wait
	Log     *slog.Logger
	GiveUp  time.Duration // longest wait, 5 minutes; then the last error is returned
	// First is the first wait, 250 ms: each one after is twice as long, 10 s at most, and half
	// of each is at random, so that the replicas that start together do not ask together.
	First time.Duration
}

// For calls try until it succeeds. It returns the error of ctx when the service is told to stop.
func (w Wait) For(ctx context.Context, try func(context.Context) error) error {
	wait, giveUp := w.First, w.GiveUp
	if wait <= 0 {
		wait = firstWait
	}
	if giveUp <= 0 {
		giveUp = giveUpAfter
	}
	started := time.Now()
	var said time.Time
	for tries := 1; ; tries++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		err := try(ctx)
		if err == nil {
			if tries > 1 {
				w.Log.Info("the "+w.What+" answers: the start goes on", "dependency", w.What, "tries", tries,
					"waitedMs", time.Since(started).Milliseconds())
			}
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		next := wait/2 + rand.N(wait/2+1)
		if !w.MayPass(err) || time.Since(started)+next > giveUp {
			return err
		}
		if said.IsZero() || time.Since(said) >= sayAgain {
			said = time.Now()
			obs.LogWarn(ctx, w.Log, "waiting for the "+w.What+" to start", err, "dependency", w.What, "tries", tries,
				"waitedMs", time.Since(started).Milliseconds())
		}
		timer := time.NewTimer(next)
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
		wait = min(2*wait, longestWait)
	}
}

// Database waits until PostgreSQL answers at dsn. A dsn that cannot be read is never quoted.
func Database(ctx context.Context, dsn string, log *slog.Logger) error {
	if _, err := pgx.ParseConfig(dsn); err != nil {
		return database.ErrConnectionString
	}
	return Wait{What: "database", MayPass: DatabaseMayPass, Log: log}.For(ctx, func(ctx context.Context) error {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		conn, err := pgx.Connect(ctx, dsn)
		if err != nil {
			return err
		}
		defer func() { _ = conn.Close(ctx) }()
		return conn.Ping(ctx)
	})
}

// DatabaseMayPass reports whether a failure to connect to PostgreSQL may pass by itself: no answer
// (refused, no such host yet, too slow), or a server that starts, stops or is full. A refused
// password, a database that does not exist, an address that is not one or a certificate that is not
// trusted is a setting to fix.
func DatabaseMayPass(err error) bool {
	var address *pgconn.ParseConfigError
	var certificate *tls.CertificateVerificationError
	if errors.As(err, &address) || errors.As(err, &certificate) {
		return false
	}
	var refused *pgconn.PgError
	if !errors.As(err, &refused) {
		return true
	}
	switch refused.Code {
	case "57P03", "57P01", "57P02", "53300":
		return true
	}
	return false
}
