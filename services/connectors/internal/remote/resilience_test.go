package remote

import (
	"context"
	"errors"
	"os"
	"path"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// The idle timeout of the resilience tests: what a poll may wait on a silent server.
const idle = time.Second

// fault is a network in front of a server that misbehaves on demand: faultyLink in the
// process, Toxiproxy in front of the real servers of scripts/test-connectors-resilience.sh.
type fault interface {
	partition(on bool)
	slow(bytesPerSecond int)
}

// server is a partner server behind a fault: dial goes through the fault, direct does not.
type server struct {
	dial, direct Dialer
	fault        fault
	dir          string // where the test writes its files
	ftp          bool   // FTP's data connections do not go through the fault
}

// servers starts each server the resilience tests run against: SFTP and FTPS in memory, and
// the OpenSSH server in a container when scripts/test-connectors-resilience.sh runs them.
func servers(t *testing.T, ftp bool) map[string]func(t *testing.T) server {
	t.Helper()
	all := map[string]func(t *testing.T) server{
		"sftp": func(t *testing.T) server {
			cfg, _ := startSFTP(t)
			direct := dialer(t, cfg)
			link, port := through(t, cfg.Host, cfg.Port)
			cfg.Port, cfg.Timeout = port, connconfig.Duration(idle)
			return server{dial: dialer(t, cfg), direct: direct, fault: link, dir: "/"}
		},
	}
	if ftp {
		// FTP's data connections go to the server's passive ports, around the fault: the fault
		// holds the control connection, which every command and every transfer's end need.
		all["ftp"] = func(t *testing.T) server {
			cfg, _ := startFTPS(t)
			direct := dialer(t, cfg)
			link, port := through(t, cfg.Host, cfg.Port)
			cfg.Port, cfg.Timeout = port, connconfig.Duration(idle)
			return server{dial: dialer(t, cfg), direct: direct, fault: link, dir: "/", ftp: true}
		}
	}
	if _, _, ok := containerConfig(t); ok {
		all["openssh"] = func(t *testing.T) server {
			dial, direct, f, _ := containerSFTP(t)
			return server{dial: dial, direct: direct, fault: f, dir: containerDir(t, direct)}
		}
	}
	return all
}

func resiliencePoller(dial Dialer, dir string, delivered *atomic.Int32) *Poller {
	return &Poller{Endpoint: "partner", Dial: dial, Dir: dir, TakeUnstable: true,
		Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1", PollTimeout: time.Minute,
		Deliver: func(context.Context, Received) error { delivered.Add(1); return nil }}
}

// settled waits for the goroutines to come back to about baseline: nothing stays stuck on a
// connection that went away.
func settled(t *testing.T, baseline int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for runtime.NumGoroutine() > baseline+8 {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<20)
			t.Fatalf("%d goroutines, %d before: some are stuck\n%s", runtime.NumGoroutine(), baseline, buf[:runtime.Stack(buf, true)])
		}
		time.Sleep(50 * time.Millisecond)
	}
}

var interchange = strings.Repeat("LIN+1++4000862141404:SRS'", 40000) // 1 MB

// A network partition at any point of a poll (before the connection, after it, in the
// middle of a download) ends the poll within a few idle timeouts, with an error and nothing
// delivered; once the network is back, the next poll takes the files, once. (The in-memory
// SFTP server of the tests cannot serve again a file whose transfer was cut: the poll after
// the partition takes a file written then.)
func TestPollEndsWhenTheNetworkGoesAway(t *testing.T) {
	for name, start := range servers(t, true) {
		for _, when := range []string{"before connecting", "after connecting", "mid-download"} {
			t.Run(name+" "+when, func(t *testing.T) {
				srv := start(t)
				if srv.ftp && when == "mid-download" {
					t.Skip("the data connection does not go through the fault")
				}
				writeRemote(t, srv.direct, path.Join(srv.dir, "orders.edi"), interchange)
				var delivered atomic.Int32
				p := resiliencePoller(srv.dial, srv.dir, &delivered)
				switch when {
				case "before connecting":
					srv.fault.partition(true)
				case "after connecting":
					p.Dial = func(ctx context.Context) (Session, error) {
						s, err := srv.dial(ctx)
						srv.fault.partition(true)
						return s, err
					}
				case "mid-download":
					srv.fault.slow(200 << 10) // five seconds for the file
					time.AfterFunc(700*time.Millisecond, func() { srv.fault.partition(true) })
				}
				baseline := runtime.NumGoroutine()
				start := time.Now()
				_, err := p.PollOnce(t.Context())
				if elapsed := time.Since(start); err == nil || elapsed > 6*idle+2*time.Second {
					t.Fatalf("poll: %v after %v; want an error within a few idle timeouts", err, elapsed)
				}
				if delivered.Load() != 0 {
					t.Fatal("a file was delivered through a broken connection")
				}
				srv.fault.partition(false)
				srv.fault.slow(0)
				p.Dial = srv.dial
				writeRemote(t, srv.direct, path.Join(srv.dir, "later.edi"), interchange)
				got, _ := p.PollOnce(t.Context())
				var later int
				for _, r := range got {
					if path.Base(r.RemotePath) == "later.edi" && r.Size == int64(len(interchange)) {
						later++
					}
				}
				if later != 1 || delivered.Load() != int32(len(got)) {
					t.Fatalf("the network back: %v, %d delivered; want later.edi taken once", got, delivered.Load())
				}
				settled(t, baseline)
			})
		}
	}
}

// A push whose network goes away in the middle ends within a few idle timeouts per attempt,
// leaves no file under the final name, and leaves no goroutine stuck. (Each attempt dials
// again: once the network is back, the next attempt starts afresh, as the poll does above.)
func TestPushEndsWhenTheNetworkGoesAway(t *testing.T) {
	for name, start := range servers(t, false) {
		t.Run(name, func(t *testing.T) {
			srv := start(t)
			a := &archive.Memory{}
			ref := put(t, a, interchange)
			p := &Pusher{Dial: srv.dial, Dir: srv.dir, Archive: a, Retry: fastRetry, AttemptTimeout: time.Minute}
			srv.fault.slow(200 << 10)
			time.AfterFunc(700*time.Millisecond, func() { srv.fault.partition(true) })
			baseline := runtime.NumGoroutine()
			start := time.Now()
			if _, err := p.Push(t.Context(), "orders.edi", ref); err == nil {
				t.Fatal("a push through a partition succeeded")
			}
			// fastRetry makes three attempts: each ends within a few idle timeouts.
			if elapsed := time.Since(start); elapsed > 3*(5*idle+time.Second) {
				t.Fatalf("the push took %v", elapsed)
			}
			s, closeSession, err := open(t.Context(), srv.direct)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.Stat(path.Join(srv.dir, "orders.edi")); err == nil {
				t.Fatal("a partial file is under the final name")
			}
			closeSession()
			srv.fault.partition(false)
			srv.fault.slow(0)
			settled(t, baseline)
		})
	}
}

// A slow server does not hold a poll beyond PollTimeout: the poll ends then, and the file is
// left for the next one.
func TestASlowServerDoesNotHoldAPollBeyondItsTimeout(t *testing.T) {
	for name, start := range servers(t, false) {
		t.Run(name, func(t *testing.T) {
			srv := start(t)
			writeRemote(t, srv.direct, path.Join(srv.dir, "orders.edi"), interchange)
			var delivered atomic.Int32
			p := resiliencePoller(srv.dial, srv.dir, &delivered)
			p.PollTimeout = 2 * time.Second
			srv.fault.slow(50 << 10) // twenty seconds for the file, never idle
			start := time.Now()
			if _, err := p.PollOnce(t.Context()); err == nil {
				t.Fatal("a download slower than the poll's timeout succeeded")
			}
			if elapsed := time.Since(start); elapsed > p.PollTimeout+2*time.Second {
				t.Fatalf("the poll took %v, its timeout is %v", elapsed, p.PollTimeout)
			}
			if delivered.Load() != 0 {
				t.Fatal("a cut download was delivered")
			}
		})
	}
}

// A server that presents another host key than the pinned one is refused, for good: the poller
// stops rather than try again, as a key changed without notice may be an attack.
func TestAChangedHostKeyStopsThePoller(t *testing.T) {
	cfg, _ := startSFTP(t)
	dials := map[string]func(SFTPConfig) (Dialer, error){"sftp": func(c SFTPConfig) (Dialer, error) { return c.Dialer(testEnv) }}
	configs := map[string]SFTPConfig{"sftp": cfg}
	if proxied, _, ok := containerConfig(t); ok {
		configs["openssh"] = proxied
		dials["openssh"] = func(c SFTPConfig) (Dialer, error) { return c.Dialer(os.Getenv) }
	}
	for name, cfg := range configs {
		t.Run(name, func(t *testing.T) {
			cfg.HostKeyFingerprint = "SHA256:" + strings.Repeat("A", 43) // the key the server had before
			dial, err := dials[name](cfg)
			if err != nil {
				t.Fatal(err)
			}
			var delivered atomic.Int32
			p := resiliencePoller(dial, "/", &delivered)
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			err = p.Run(ctx, 50*time.Millisecond, nil)
			if !errors.Is(err, ErrHostKey) || !retry.IsPermanent(err) || ctx.Err() != nil {
				t.Fatalf("Run: %v; want it stopped on the host key", err)
			}
		})
	}
}
