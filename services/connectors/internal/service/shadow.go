package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// Shadow mode (#159, docs/pilot.md): the installation processes copies of real traffic next to the
// EDI provider it would replace, and nothing it makes reaches anyone. Every outbound file of every
// environment goes through the connectors (ADR 10), ERP files, interchanges, CONTRLs, mails,
// webhooks and alerts alike, so the connectors are the one place that enforces it:
//
//   - a destination, whatever its kind, is the folder <dir>/<environment>/<endpoint> and nothing
//     else: its server, mailbox, URL or drop folder is never used, its secrets are never read
//     (addShadowEndpoint), and every delivery is written there where all of them pass (handle),
//     whatever registered its destination;
//   - no partner's server and no mailbox is polled, since taking a file there would take it from
//     the provider: files come in by a folder, or by the SFTP gateway, as copies;
//   - no certificate nor host key is checked, and a connection test reaches nothing;
//   - the destination guard refuses every connection (egress.Policy.RefuseAll), should anything above have
//     a hole; compose.shadow.yaml takes the network that reaches the Internet away besides.
//
// It is a setting of the process, read once from ShadowVariable, which the configuration file must
// confirm (CheckShadow): no flow, no endpoint, no job and no call of the api can name either, so
// none can turn it off, and the loss of one of them stops the service.

// ShadowVariable names the folder of the shadow mode. Set, the connectors are in shadow mode.
const ShadowVariable = "LIBREDI_SHADOW_DIR"

// ShadowDir is the folder of the shadow mode, or "" when it is off. A folder that is not there or
// that cannot be written to is an error: the service does not start, rather than start without it.
// So is a variable set to spaces: whoever set it meant the mode on.
func ShadowDir(getenv func(string) string) (string, error) {
	value := getenv(ShadowVariable)
	if value == "" {
		return "", nil
	}
	dir := strings.TrimSpace(value)
	if !filepath.IsAbs(dir) {
		return "", fmt.Errorf("%s must be the absolute path of a folder, got %q", ShadowVariable, value)
	}
	info, err := os.Stat(dir)
	if err != nil {
		return "", fmt.Errorf("%s: %w", ShadowVariable, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("%s: %s is not a folder", ShadowVariable, dir)
	}
	probe, err := os.CreateTemp(dir, ".libredi-shadow-*")
	if err != nil {
		return "", fmt.Errorf("%s: the folder cannot be written to: %w", ShadowVariable, err)
	}
	return dir, errors.Join(probe.Close(), os.Remove(probe.Name()))
}

// CheckShadow refuses a start where ShadowVariable (dir) and the configuration do not say the same,
// and a folder that is polled inside the shadow folder, whose deliveries would come back in.
func (c *Config) CheckShadow(dir string) error {
	switch {
	case c.Shadow && dir == "":
		return fmt.Errorf("the configuration says \"shadow\": true, and %s is not set: nothing starts, rather than deliver to the endpoints. Put compose.shadow.yaml back in COMPOSE_FILE. Shadow mode is never taken off on a pilot's machine: what it has queued would go to the real endpoints (docs/pilot.md)", ShadowVariable)
	case !c.Shadow && dir != "":
		return fmt.Errorf("%s is set, and the configuration does not say \"shadow\": true: add it, so that the loss of either stops the connectors instead of sending", ShadowVariable)
	case dir == "":
		return nil
	}
	var errs []error
	for _, e := range c.Endpoints {
		if e.Folder == nil || e.Poll == nil {
			continue
		}
		if inside, err := filepath.Rel(dir, e.Folder.Dir); err == nil && filepath.IsLocal(inside) {
			errs = append(errs, fmt.Errorf("endpoint %q polls %s, inside the shadow folder: it would take in what Libredi delivers", e.Name, e.Folder.Dir))
		}
	}
	return errors.Join(errs...)
}

// sends reports whether e is a destination: a job may name it. A kind this does not know is none,
// so that in shadow mode its jobs fail (UNKNOWN_ENDPOINT) rather than leave.
func (e Endpoint) sends() bool {
	switch e.Kind {
	case KindSFTP, KindFTP:
		return e.Push != nil
	case KindFolder:
		return e.Poll == nil
	case KindSMTP, KindWebhook:
		return true
	}
	return false
}

// addShadowEndpoint is addEndpoint in shadow mode: it reports whether the endpoint is done with,
// which every endpoint is but a folder that is polled, where the copies come in.
func (s *Service) addShadowEndpoint(e Endpoint, env string) (done bool) {
	if e.sends() {
		// Its folder is there from the start: a comparison tells an endpoint that received nothing yet
		// from one that is not the right one. A delivery makes it again, and says why it cannot.
		if err := os.MkdirAll(filepath.Join(s.shadow, env, e.Name), 0o750); err != nil {
			obs.LogWarn(context.Background(), s.log, "shadow mode: cannot make the folder of an endpoint", err, "endpoint", e.Name, "environment", env)
		}
		s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error { return s.writeShadow(ctx, env, d) }
	}
	if e.Poll == nil {
		return true
	}
	if e.Kind != KindFolder {
		s.log.Warn("shadow mode: this endpoint is not polled, as it would take the files from who receives them today",
			"endpoint", e.Name, "environment", env, "kind", e.Kind)
		return true
	}
	return false
}

// writeShadow writes what a delivery would have sent into the folder of its endpoint, as the name
// it would have had there. Nobody takes the files away from it, as an ERP or a partner does, so a
// name belongs to the first delivery that has it: another one (a flow whose file names are as
// configured) gets the start of its key before the name, even for the same content, since a file
// sent twice is a difference the pilot must see. The end of the name stays, by which
// `libredi compare` tells the files of a format apart.
func (s *Service) writeShadow(ctx context.Context, env string, d Delivery) error {
	dir := filepath.Join(s.shadow, env, d.Endpoint)
	// Who has each name, by the key of the delivery: a retry finds its own. Apart from the files.
	names := filepath.Join(s.shadow, ".names", env, d.Endpoint)
	for _, d := range []string{dir, names} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			return err
		}
	}
	key := deliveryKey(d)
	err := dropfolder.Write(ctx, dropfolder.Config{Dir: names}, d.FileName, strings.NewReader(key))
	if errors.Is(err, dropfolder.ErrExists) {
		var owner []byte
		owner, err = os.ReadFile(filepath.Join(names, d.FileName))
		if string(owner) != key {
			d.FileName = shadowName(key, d.FileName)
		}
	}
	if err != nil {
		return err
	}
	folder := dropfolder.Config{Dir: dir}
	if err := folder.Validate(); err != nil {
		return err
	}
	return s.writeFolder(ctx, folder, d)
}

// shadowName puts the start of a delivery's key before a file name, and cuts the start of a name
// that would then be too long.
func shadowName(key, name string) string {
	prefix := key[:12] + "-"
	for len(prefix)+len(name) > dropfolder.MaxDeliveryNameBytes {
		_, size := utf8.DecodeRuneInString(name)
		name = name[size:]
	}
	return prefix + name
}
