// Command connectors is the Libredi service for outbound and polling transports.
//
// With CONNECTORS_CONFIG naming a configuration file (internal/service.Config), it polls
// the source endpoints, hands received files to the api intake, and takes
// transport.deliver jobs to send files to the destination endpoints. Without it, it only
// serves /healthz.
package main

import (
	"context"
	"fmt"
	"io"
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
	"github.com/imapanda/libredi/services/connectors/internal/server"
	"github.com/imapanda/libredi/services/connectors/internal/service"
)

// jobsGrace is how long running jobs may finish on SIGTERM before they are given back:
// under the 20 s stop_grace_period of compose.yaml, with the HTTP drain after it.
const jobsGrace = 8 * time.Second

const name = "connectors"

func main() {
	os.Exit(run(os.Args[1:], os.Getenv, os.Stdout))
}

// run returns the process exit code: 0 on success, 1 on failure, 2 on bad configuration.
//
//	connectors healthcheck   probes the local /healthz (container HEALTHCHECK)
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
		if err := server.Check(context.Background(), fmt.Sprintf("http://127.0.0.1:%d/healthz", port)); err != nil {
			logger.Error("health check failed", "error", err)
			return 1
		}
		return 0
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

	// Metrics on a port of their own, for whoever scrapes the internal network; the
	// service's port sits behind the reverse proxy.
	var registry *obs.Registry
	if metricsPort != 0 {
		registry = obs.NewRegistry()
		ml, err := net.Listen("tcp", fmt.Sprintf(":%d", metricsPort))
		if err != nil {
			_ = listener.Close()
			logger.Error("cannot listen", "port", metricsPort, "error", err)
			return 1
		}
		go func() { _ = server.Serve(ctx, ml, registry.Handler(), 2*time.Second) }()
	}

	// The connection test the api calls, behind the shared service secret; without a
	// secret it refuses every call.
	secret, err := conntest.SecretFromEnv(getenv)
	if err != nil {
		_ = listener.Close()
		logger.Error("invalid configuration", "error", err)
		return 2
	}
	// Outbound connections, the connection test's included, go through the destination
	// guard: a request cannot make the connectors reach the internal network.
	egress.SetDefault(egress.Policy{})
	mux := http.NewServeMux()
	tester := &conntest.Tester{Getenv: getenv}
	mux.Handle("/v1/endpoints/test", &conntest.Handler{Tester: tester, Secret: secret, Log: logger})

	var svc *service.Service
	if path := getenv("CONNECTORS_CONFIG"); path != "" {
		cfg, err := service.Load(path)
		if err != nil {
			_ = listener.Close()
			logger.Error("invalid configuration", "error", err)
			return 2
		}
		// Every outbound connection of the endpoints goes through the destination guard:
		// no loopback, private, link-local or metadata address unless the configuration
		// allows it (validated by Load).
		tester.AllowedEnvs = cfg.EndpointEnvs()
		if cfg.ConnectionTest != nil {
			tester.AllowedDirs = cfg.ConnectionTest.AllowedDirs
			tester.AllowedEnvPrefixes = cfg.ConnectionTest.AllowedEnvPrefixes
		}
		policy, _ := cfg.EgressPolicy()
		egress.SetDefault(policy)
		if svc, err = service.New(ctx, cfg, getenv, logger, service.Options{Metrics: registry}); err != nil {
			_ = listener.Close()
			logger.Error("cannot start the connectors", "error", err)
			return 2
		}
	}
	ran := make(chan struct{})
	go func() {
		defer close(ran)
		if svc != nil {
			svc.Run(ctx, jobsGrace)
		}
	}()

	logger.Info("listening", "service", name, "port", port)
	// Everything else: /healthz, and SFTPGo's upload hook when the configuration names it.
	mux.Handle("/", svc.Handler(server.New(name)))
	err = server.Serve(ctx, listener, mux, 10*time.Second)
	<-ran // jobs given back or finished, pollers stopped
	if err != nil {
		logger.Error("server stopped with an error", "error", err)
		return 1
	}
	logger.Info("shut down", "service", name)
	return 0
}
