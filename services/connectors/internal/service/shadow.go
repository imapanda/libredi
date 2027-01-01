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
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Shadow mode (#159, docs/pilot.md): the installation processes copies of real traffic next to the
// EDI provider it would replace, and nothing it makes reaches anyone. Every outbound file of every
// environment goes through the connectors (ADR 10), ERP files, interchanges, CONTRLs, mails,
// webhooks and alerts alike, so the connectors are the one place that enforces it:
//
//   - a destination, whatever its kind, is the folder <dir>/<environment>/<endpoint> and nothing
//     else: its server, mailbox, URL or drop folder is never used, its secrets are never read;
//   - no partner's server and no mailbox is polled, since taking a file there would take it from
//     the provider: files come in by a folder, or by the SFTP gateway, as copies;
//   - no certificate nor host key is checked, and a connection test reaches nothing;
//   - the destination guard refuses every connection (egress.Policy.RefuseAll), should anything above have
//     a hole; compose.shadow.yaml takes the network that reaches the Internet away besides.
//
// It is a setting of the process, read once from ShadowVariable: no flow, no endpoint, no job and
// no call of the api can name it, so none can turn it off.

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
// it would have had there. Nobody takes the files away from it, as an ERP or a partner does: a name
// used again for another content (a flow whose file names are as configured) gets the start of the
// delivery's key before it, the same at each retry, and the end of the name stays, by which
// `libredi compare` tells the files of a format apart.
func (s *Service) writeShadow(ctx context.Context, env string, d Delivery) error {
	dir := filepath.Join(s.shadow, env, d.Endpoint)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	folder := dropfolder.Config{Dir: dir}
	if err := folder.Validate(); err != nil {
		return err
	}
	err := s.writeFolder(ctx, folder, d)
	// Another file under that name, not one that could not be read this time.
	if !errors.Is(err, dropfolder.ErrExists) || !retry.IsPermanent(err) {
		return err
	}
	again := d
	again.FileName = shadowName(deliveryKey(d), d.FileName)
	return s.writeFolder(ctx, folder, again)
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
