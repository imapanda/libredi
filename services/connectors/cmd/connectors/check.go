package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"unicode"

	"github.com/imapanda/libredi/services/connectors/internal/conntest"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/service"
)

// checkEndpoints is the check-endpoints subcommand, for scripts/diagnose.sh: it tests every
// endpoint of CONNECTORS_CONFIG with the service's own configuration and secrets, and whether the
// api takes the intake token, transferring nothing. It writes one line for each, its fields
// separated by tabs (pass, warn or fail; the endpoint; what was found; what to do), and returns 1
// when one failed, 2 when the configuration cannot be used.
func checkEndpoints(getenv func(string) string, stdout io.Writer) int {
	write := func(c conntest.Check) {
		_, _ = fmt.Fprintf(stdout, "%s\t%s\t%s\t%s\n", c.Level, oneLine(c.Name), oneLine(c.Message), oneLine(c.Next))
	}
	refuse := func(message string) int {
		write(conntest.Check{Level: conntest.Fail, Name: "configuration", Message: message,
			Next: "fix connectors/connectors.json of the configuration folder, then restart the connectors (docs/connectors.md#configuration)"})
		return 2
	}
	path := getenv("CONNECTORS_CONFIG")
	if path == "" {
		return refuse("CONNECTORS_CONFIG names no configuration")
	}
	cfg, err := service.Load(path)
	if err != nil {
		return refuse(err.Error())
	}
	shadow, err := service.ShadowDir(getenv)
	if err != nil {
		return refuse(err.Error())
	}
	if err := cfg.CheckShadow(shadow); err != nil {
		return refuse(err.Error())
	}
	policy, err := cfg.EgressPolicy()
	if err != nil {
		return refuse(err.Error())
	}
	// In shadow mode nothing is reached, by this command no more than by the service.
	policy.RefuseAll = shadow != ""
	egress.SetDefault(policy)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	code := 0
	// Without its store, an endpoint with a stored secret fails its own check, and the others run.
	var opener conntest.Opener
	if store, closeStore, err := service.NewSecretStore(ctx, cfg, getenv); err != nil {
		write(conntest.Check{Level: conntest.Fail, Name: "sealing keys", Message: err.Error(),
			Next: "docs/operations.md#the-sealing-keys-of-the-secrets"})
		code = 1
	} else {
		defer closeStore()
		if store != nil {
			opener = store
		}
	}
	conntest.CheckConfigured(ctx, cfg, getenv, opener, shadow != "", func(c conntest.Check) {
		write(c)
		if c.Level == conntest.Fail {
			code = 1
		}
	})
	return code
}

// oneLine keeps a field on its line: no tab, no line break, no other control character, nor one
// that changes the direction of the text, which could show a line as it is not.
func oneLine(s string) string {
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || (r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069)
	}), " ")
}
