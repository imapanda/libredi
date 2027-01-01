package service

import (
	"path/filepath"
	"testing"
)

// The configuration files that the last release shipped, which operators wrote theirs from, still
// load, and no mailbox is left off for want of a setting. They are copies of that release's own
// files, made with `pnpm --filter @libredi/compatibility capture`: a test of packages/compatibility
// compares them with the release, and its README says what to do when this test fails.
func TestConfigurationOfTheLastRelease(t *testing.T) {
	// The endpoints that now stay off until the operator changes them, and the upgrade note that says
	// so: each is a break that a person accepted.
	accepted := map[string]string{
		"connectors/connectors.example.json acme-mail": `no authServId: docs/upgrades.md, "Contracts changed since 1.0.0-rc.1" (#489)`,
	}

	off := map[string]bool{}
	for _, file := range []string{
		"connectors/connectors.example.json", "connectors/connectors.compose.json", "e2e/connectors.json",
	} {
		cfg, err := Load(filepath.Join("testdata", "release", filepath.FromSlash(file)))
		if err != nil {
			t.Errorf("a configuration of the last release is refused: %v", err)
			continue
		}
		for _, e := range cfg.Endpoints {
			if e.IMAP == nil {
				continue
			}
			if err := e.IMAP.SenderCheck(); err != nil {
				name := file + " " + e.Name
				off[name] = true
				if accepted[name] == "" {
					t.Errorf("%s: endpoint %q now stays off: %v", file, e.Name, err)
				}
			}
		}
	}
	for name, note := range accepted {
		if !off[name] {
			t.Errorf("endpoint %q runs as it did: take it out of the accepted breaks (%s)", name, note)
		}
	}
}
