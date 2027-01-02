package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/conntest"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/service"
)

// checkConfigIn bounds the check-config subcommand: an upgrade waits for it, and a database that does not
// answer must not hold it.
const checkConfigIn = 30 * time.Second

// noQueue is the deliver queue of a service that is put together and never run: whether the queues exist
// is the migrations' business, and this can run before them.
type noQueue struct{ jobs.Queue }

// checkConfig is the check-config subcommand: it puts the service together as its start does, from
// CONNECTORS_CONFIG and the secrets it names, without running it. It calls no partner, no api and no SFTP
// gateway; it reads the stored secrets in the database, and changes nothing there. It writes every problem
// it finds, one on a line, and returns 0 when the connectors would start, 1 when they would not or would
// leave an endpoint off, and 2 without a configuration to check. It does not try the connection to the
// database when no secret is stored there, nor the queues, which the migrations make. An upgrade runs it
// with the new image before it stops anything.
func checkConfig(getenv func(string) string, stdout io.Writer) int {
	path := getenv("CONNECTORS_CONFIG")
	if path == "" {
		_, _ = fmt.Fprintln(stdout, "CONNECTORS_CONFIG names no configuration to check")
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, checkConfigIn)
	defer cancel()
	var problems []string
	note := func(err error) {
		// Errors that were joined come one on a line.
		for line := range strings.SplitSeq(err.Error(), "\n") {
			if line = oneLine(line); line != "" && !slices.Contains(problems, line) {
				problems = append(problems, line)
			}
		}
	}
	if _, err := conntest.SecretFromEnv(getenv); err != nil {
		note(err)
	}
	endpoints := 0
	if cfg, err := service.Load(path); err != nil {
		note(err)
	} else {
		endpoints = len(cfg.Endpoints)
		// The shadow mode (docs/pilot.md), which the start refuses to lose or to take up by half.
		shadow, err := service.ShadowDir(getenv)
		if err == nil {
			err = cfg.CheckShadow(shadow)
		}
		if err != nil {
			note(err)
		}
		// The start goes on without such a mailbox, and says so in the log: no mail is taken.
		for _, e := range cfg.Endpoints {
			if e.IMAP == nil || cfg.Shadow {
				continue
			}
			if err := e.IMAP.SenderCheck(); err != nil {
				note(fmt.Errorf("endpoint %q would stay off: %w", e.Name, err))
			}
		}
		opts := service.Options{Queue: noQueue{}, Shadow: shadow}
		// The AS2 gateway, whose settings are in the environment (compose.as2.yaml).
		if as2, err := service.AS2FromEnv(getenv); err != nil {
			note(err)
		} else {
			opts.AS2 = as2
		}
		store, closeStore, err := service.NewSecretStore(ctx, cfg, getenv)
		if err != nil {
			note(err)
			// The others are looked at all the same.
			cfg.Endpoints = slices.DeleteFunc(cfg.Endpoints, func(e service.Endpoint) bool { return len(secret.StoredFields(&e)) > 0 })
		} else {
			defer closeStore()
			if store != nil {
				opts.Secrets = store
			}
		}
		if svc, err := service.New(ctx, cfg, getenv, slog.New(slog.DiscardHandler), opts); err != nil {
			note(err)
		} else {
			svc.Close()
		}
	}
	for _, p := range problems {
		_, _ = fmt.Fprintln(stdout, p)
	}
	if len(problems) > 0 {
		_, _ = fmt.Fprintf(stdout, "The connectors would not start as they should: %d to fix in %s, or in the secrets it names.\n", len(problems), path)
		return 1
	}
	_, _ = fmt.Fprintf(stdout, "OK: the connectors would start, with %d endpoints.\n", endpoints)
	return 0
}
