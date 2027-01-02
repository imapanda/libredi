package startup

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var errRefused = errors.New("connection refused to secret-host")

func waiting(log *bytes.Buffer) Wait {
	return Wait{What: "database", First: time.Millisecond, Log: slog.New(slog.NewJSONHandler(log, nil)),
		MayPass: func(err error) bool { return errors.Is(err, errRefused) }}
}

func TestWaitsUntilItAnswersAndSaysSoOnce(t *testing.T) {
	var log bytes.Buffer
	tries := 0
	err := waiting(&log).For(context.Background(), func(context.Context) error {
		if tries++; tries < 5 {
			return errRefused
		}
		return nil
	})
	if err != nil || tries != 5 {
		t.Fatalf("For() = %v after %d tries", err, tries)
	}
	if got := log.String(); strings.Count(got, "waiting for the database to start") != 1 ||
		!strings.Contains(got, "the start goes on") || strings.Contains(got, "secret-host") {
		t.Fatalf("log:\n%s", got)
	}
}

func TestDoesNotWaitForWhatDoesNotPass(t *testing.T) {
	wrong := errors.New("password authentication failed")
	tries := 0
	err := waiting(&bytes.Buffer{}).For(context.Background(), func(context.Context) error { tries++; return wrong })
	if !errors.Is(err, wrong) || tries != 1 {
		t.Fatalf("For() = %v after %d tries", err, tries)
	}
}

func TestGivesUpAfterItsTime(t *testing.T) {
	w := waiting(&bytes.Buffer{})
	w.GiveUp = 30 * time.Millisecond
	if err := w.For(context.Background(), func(context.Context) error { return errRefused }); !errors.Is(err, errRefused) {
		t.Fatalf("For() = %v, want the last error", err)
	}
}

func TestEndsAtOnceWhenToldToStop(t *testing.T) {
	w := waiting(&bytes.Buffer{})
	w.First, w.GiveUp = time.Hour, 10*time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	tried := make(chan struct{}, 1)
	go func() {
		done <- w.For(ctx, func(context.Context) error { tried <- struct{}{}; return errRefused })
	}()
	// The wait after the first try is longer than the test.
	<-tried
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("For() = %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("For() goes on after the service was told to stop")
	}
}

func TestAnAddressThatIsNotOneDoesNotPass(t *testing.T) {
	_, err := pgx.ParseConfig("postgres://u:pw@host:port/x")
	if err == nil || DatabaseMayPass(fmt.Errorf("database: %w", err)) {
		t.Fatalf("DatabaseMayPass(%v) = true", err)
	}
}

func TestDatabaseMayPass(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{errors.New("dial tcp: connection refused"), true},
		{context.DeadlineExceeded, true},
		{&pgconn.PgError{Code: "57P03"}, true},  // the database system is starting up
		{&pgconn.PgError{Code: "53300"}, true},  // too many connections
		{&pgconn.PgError{Code: "28P01"}, false}, // password authentication failed
		{&pgconn.PgError{Code: "3D000"}, false}, // database does not exist
		{fmt.Errorf("tls: %w", &tls.CertificateVerificationError{Err: errors.New("unknown authority")}), false},
	} {
		if got := DatabaseMayPass(tc.err); got != tc.want {
			t.Errorf("DatabaseMayPass(%v) = %v", tc.err, got)
		}
	}
}
