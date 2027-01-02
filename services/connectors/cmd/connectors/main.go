// Command connectors is the Libredi service for outbound and polling transports.
//
// With CONNECTORS_CONFIG naming a configuration file (internal/service.Config), it polls
// the source endpoints, hands received files to the api intake, and takes
// transport.deliver jobs to send files to the destination endpoints. Without it, it only
// serves /healthz.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/conntest"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/server"
	"github.com/imapanda/libredi/services/connectors/internal/service"
	"github.com/imapanda/libredi/services/connectors/internal/startup"
)

// The times of a shutdown, under the 20 s stop_grace_period of compose.yaml. The running jobs have
// jobsGrace to finish before they are given back, and jobs.CommitGrace more when their file has
// left; the requests, meanwhile, drainGrace. What is not over after stopWithin, a poll that hears
// nothing of the end, is left behind: the process exits.
const (
	jobsGrace  = 10 * time.Second
	drainGrace = 12 * time.Second
	stopWithin = 18 * time.Second
)

// testsAtOnce is how many connection tests a replica runs at once: each may take 9 seconds, and
// opens connections to a partner's server beside those of the transfers. The api passes the
// refusal of one more on to the operator who asked for it, with when to retry.
const testsAtOnce = 4

const name = "connectors"

func main() {
	os.Exit(run(os.Args[1:], os.Getenv, os.Stdout))
}

// run returns the process exit code: 0 on success, 1 on failure, 2 on bad configuration.
//
//	connectors healthcheck   probes the local /readyz (container HEALTHCHECK)
//	connectors rewrap-secrets  seals the endpoints' stored secrets again to the current sealing
//	                         key after a rotation of LIBREDI_SEAL_PRIVATE_KEYS, then exits (0: done,
//	                         1: a value could not be rewrapped or the database failed, 2: bad
//	                         configuration); it listens on no port
//	connectors check-endpoints  tests every endpoint of CONNECTORS_CONFIG and the intake token,
//	                         transferring nothing, and writes a line for each (0: none failed, 1:
//	                         one failed, 2: bad configuration); scripts/diagnose.sh runs it
//	connectors check-config  says every problem of CONNECTORS_CONFIG, and of the secrets it
//	                         names, that would keep the connectors from starting, without
//	                         starting them or calling a partner (0: none, 1: some, 2: no
//	                         configuration); an upgrade runs it with the new image first
//	connectors seal-public-key  prints the api's LIBREDI_SEAL_PUBLIC_KEY line: the public key of
//	                         the current key of LIBREDI_SEAL_PRIVATE_KEYS (2: not set or bad)
//	connectors               serves until SIGTERM or SIGINT, then drains and exits
func run(args []string, getenv func(string) string, stdout io.Writer) int {
	level, levelErr := obs.LevelFromEnv(getenv)
	logger := obs.NewLogger(name, stdout, level)
	if levelErr != nil {
		logger.Error("invalid configuration", "error", levelErr.Error())
		return 2
	}

	port, err := config.PortFromEnv(getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}
	metricsPort, err := obs.MetricsPort(getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}

	if len(args) > 0 && args[0] == "healthcheck" {
		// Ready, and not only alive: what Docker calls healthy can do its work.
		if err := server.Check(context.Background(), fmt.Sprintf("http://127.0.0.1:%d/readyz", port)); err != nil {
			logger.Error("health check failed", "error", err)
			return 1
		}
		return 0
	}

	// What the libraries log by themselves goes with our lines, without what it quotes.
	log.SetFlags(log.Lshortfile)
	log.SetOutput(obs.LibraryLog(logger))

	if len(args) > 0 && args[0] == "rewrap-secrets" {
		return rewrapSecrets(getenv, logger)
	}
	if len(args) > 0 && args[0] == "check-endpoints" {
		return checkEndpoints(getenv, stdout)
	}
	if len(args) > 0 && args[0] == "check-config" {
		return checkConfig(getenv, stdout)
	}
	if len(args) > 0 && args[0] == "seal-public-key" {
		ring, err := secret.ParseKeyring(getenv(secret.KeysVariable))
		if err != nil {
			logger.Error("invalid configuration", "error", err)
			return 2
		}
		// A public key is not a secret: it goes to the api's environment.
		_, _ = fmt.Fprintf(stdout, "LIBREDI_SEAL_PUBLIC_KEY=%s\n", ring.PublicKey())
		return 0
	}

	if len(args) > 0 {
		// Started instead, it would take the files of partners while a script waits for an answer.
		logger.Error("unknown command", "command", args[0])
		return 2
	}

	// The shadow mode (docs/pilot.md): a folder that cannot be used stops the start here, before
	// anything could leave.
	shadow, err := service.ShadowDir(getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}

	// Every interface: inside a container the port is only reachable through the proxy.
	listener, err := net.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		logger.Error("cannot listen", "port", port, "error", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	// Restore the default signal behaviour as soon as shutdown starts: a second SIGTERM or
	// Ctrl-C then ends the process at once instead of being swallowed during the drain.
	context.AfterFunc(ctx, stop)
	late := make(chan struct{})
	context.AfterFunc(ctx, func() { time.AfterFunc(stopWithin, func() { close(late) }) })

	// From here the process answers, and says it is not ready until it can work: it may have to wait
	// for its database first.
	front := server.NewFront(name, logger)
	context.AfterFunc(ctx, front.Stop)
	var served error
	down := make(chan struct{})
	go func() {
		defer close(down)
		served = server.Serve(ctx, listener, front, drainGrace)
	}()
	// Whatever ends the service, its server ends with it.
	defer func() { stop(); <-down }()
	logger.Info("listening", "service", name, "port", port)

	// Metrics on a port of their own, for whoever scrapes the internal network; the
	// service's port sits behind the reverse proxy.
	var registry *obs.Registry
	if metricsPort != 0 {
		registry = obs.NewRegistry()
		ml, err := net.Listen("tcp", fmt.Sprintf(":%d", metricsPort))
		if err != nil {
			logger.Error("cannot listen", "port", metricsPort, "error", err)
			return 1
		}
		go func() { _ = server.Serve(ctx, ml, registry.Handler(), 2*time.Second) }()
	}

	// The connection test the api calls, behind the shared service secret; without a
	// secret it refuses every call.
	serviceSecret, err := conntest.SecretFromEnv(getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}
	// Outbound connections, the connection test's included, go through the destination
	// guard: a request cannot make the connectors reach the internal network.
	// In shadow mode, it makes them reach nothing at all.
	egress.SetDefault(egress.Policy{RefuseAll: shadow != ""})
	mux := http.NewServeMux()
	tester := &conntest.Tester{Getenv: getenv, Shadow: shadow != ""}
	// The file of the service secret is never a secret of a test.
	tester.RefuseFile(getenv("CONNECTORS_API_SECRET_FILE"))
	mux.Handle("/v1/endpoints/test", server.NewLimiter(registry).AtOnce("tests", testsAtOnce,
		&conntest.Handler{Tester: tester, Secret: serviceSecret, Log: logger}))

	var svc *service.Service
	if path := getenv("CONNECTORS_CONFIG"); path != "" {
		cfg, err := service.Load(path)
		if err != nil {
			logger.Error("invalid configuration", "error", err)
			return 2
		}
		if err := cfg.CheckShadow(shadow); err != nil {
			_ = listener.Close()
			logger.Error("invalid configuration", "error", err)
			return 2
		}
		// The endpoints' variables and files, each for a test of its own endpoints only, and
		// the prefixes and folders of connectionTest.
		tester.Configure(cfg)
		if !cfg.Database.IsZero() {
			dsn, err := cfg.Database.Resolve(getenv)
			if err != nil {
				logger.Error("invalid configuration", "error", err)
				return 2
			}
			if err := startup.Database(ctx, string(dsn), logger); err != nil {
				return notStarted(ctx, logger, "the database cannot be used", err)
			}
		}
		// The endpoints' sealed secrets: opened at start-up, and by the connection test for
		// the endpoints the configuration names, and only for their own destination.
		store, closeStore, err := service.NewSecretStore(ctx, cfg, getenv)
		if err != nil {
			return notStarted(ctx, logger, "invalid configuration", err)
		}
		defer closeStore()
		opts := service.Options{Metrics: registry, Shadow: shadow}
		if opts.AS2, err = service.AS2FromEnv(getenv); err != nil {
			_ = listener.Close()
			logger.Error("invalid configuration", "error", err)
			return 2
		}
		if store != nil {
			tester.Opener, tester.Endpoints = store, conntest.DestinationsFrom(cfg)
			opts.Secrets = store
		}
		// Every outbound connection of the endpoints goes through the destination guard:
		// no loopback, private, link-local or metadata address unless the configuration
		// allows it (validated by Load).
		policy, _ := cfg.EgressPolicy()
		policy.RefuseAll = shadow != ""
		egress.SetDefault(policy)
		if svc, err = service.New(ctx, cfg, getenv, logger, opts); err != nil {
			return notStarted(ctx, logger, "cannot start the connectors", err)
		}
	}
	// SFTPGo's upload hook, when the configuration names it.
	mux.Handle("/", svc.Handler(server.New(name)))
	front.Open(server.Guarded(mux, logger), svc.Checks())

	ran := make(chan struct{})
	go func() {
		defer close(ran)
		if svc != nil {
			svc.Run(ctx, jobsGrace)
		}
	}()

	<-down
	stop() // the server may have failed by itself: the rest stops with it
	select {
	case <-ran: // jobs given back or finished, pollers stopped
	case <-late:
		logger.Error("stopped without waiting for what did not end in time")
		return 1
	}
	return stopped(served, logger)
}

// notStarted is the exit code of a service that could not start: 0 when it was told to stop
// meanwhile, which is what then failed, and otherwise 2, with the reason in the log.
func notStarted(ctx context.Context, logger *slog.Logger, msg string, err error) int {
	if ctx.Err() != nil {
		logger.Info("shut down before it had started", "service", name)
		return 0
	}
	logger.Error(msg, "error", err)
	return 2
}

// stopped is the exit code of a service whose server has stopped: 0, even when requests had to be
// cut, since their callers send them again; 1 when the server failed.
func stopped(err error, logger *slog.Logger) int {
	switch {
	case errors.Is(err, server.ErrCut):
		logger.Warn(err.Error())
	case err != nil:
		logger.Error("server stopped with an error", "error", err)
		return 1
	}
	logger.Info("shut down", "service", name)
	return 0
}

// rewrapSecrets is the rewrap-secrets subcommand: the database of CONNECTORS_CONFIG and the
// private sealing keys of LIBREDI_SEAL_PRIVATE_KEYS (the new key first, the old ones after it),
// once the api seals to the new public key. It logs one line
// with the counts and the failed values' endpoint ids, fields and codes, never a value.
func rewrapSecrets(getenv func(string) string, logger *slog.Logger) int {
	path := getenv("CONNECTORS_CONFIG")
	if path == "" {
		logger.Error("invalid configuration", "error", "rewrap-secrets needs CONNECTORS_CONFIG, for its database")
		return 2
	}
	cfg, err := service.Load(path)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}
	if cfg.Database.IsZero() {
		logger.Error("invalid configuration", "error", "rewrap-secrets needs database in the configuration")
		return 2
	}
	ring, err := secret.ParseKeyring(getenv(secret.KeysVariable))
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	store, closeStore, err := service.NewSecretStore(ctx, cfg, getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 2
	}
	defer closeStore()
	report, err := store.RewrapAll(ctx)
	if err != nil {
		logger.Error("cannot rewrap the secrets", "error", err, "rewrapped", report.Rewrapped, "changedMeanwhile", report.ChangedMeanwhile)
		return 1
	}
	if len(report.Failed) > 0 {
		logger.Error("some secrets could not be rewrapped", "currentKey", ring.Current(), "rewrapped", report.Rewrapped,
			"changedMeanwhile", report.ChangedMeanwhile, "failed", report.Failed)
		return 1
	}
	logger.Info("secrets rewrapped", "currentKey", ring.Current(), "rewrapped", report.Rewrapped,
		"changedMeanwhile", report.ChangedMeanwhile, "failed", report.Failed)
	return 0
}
