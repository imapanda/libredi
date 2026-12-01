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
	"log/slog"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/config"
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
	logger := slog.New(slog.NewJSONHandler(stdout, nil))

	port, err := config.PortFromEnv(getenv)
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

	var svc *service.Service
	if path := getenv("CONNECTORS_CONFIG"); path != "" {
		cfg, err := service.Load(path)
		if err != nil {
			_ = listener.Close()
			logger.Error("invalid configuration", "error", err)
			return 2
		}
		if svc, err = service.New(ctx, cfg, getenv, logger, service.Options{}); err != nil {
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
	err = server.Serve(ctx, listener, svc.Handler(server.New(name)), 10*time.Second)
	<-ran // jobs given back or finished, pollers stopped
	if err != nil {
		logger.Error("server stopped with an error", "error", err)
		return 1
	}
	logger.Info("shut down", "service", name)
	return 0
}
