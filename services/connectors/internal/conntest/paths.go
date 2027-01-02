package conntest

import (
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// DefaultAllowedDirs is where a connection test may read files when the configuration
// names no folder: the mounted Docker secrets.
var DefaultAllowedDirs = []string{"/run/secrets"}

// errPath refuses a file or folder of a test request outside the allowed folders. It is
// the same whether the path does not exist or lies elsewhere, so that a request cannot
// learn which files the connectors can read.
var errPath = fmt.Errorf("%w: a file or folder of the test is not under a folder allowed for connection tests", ErrBadRequest)

func (t *Tester) allowedDirs() []string {
	if t.AllowedDirs == nil {
		return DefaultAllowedDirs
	}
	return t.AllowedDirs
}

// errEnv refuses an environment variable a test may not read. Like errPath, it is the
// same whether the variable is set or not, and never shows a value.
var errEnv = fmt.Errorf("%w: a secret of the test names an environment variable that connection tests may not read", ErrBadRequest)

// envAllowed reports whether a test that connects to dest may read the environment
// variable: one an endpoint of the configuration names, only for that endpoint's own
// destination; one no endpoint names, if allowed by name or prefix; never the variables of
// the service itself (its database, its service secret).
func (t *Tester) envAllowed(name, endpointID string, dest Destination) bool {
	if forbiddenEnv(name) {
		return false
	}
	if pins, named := t.Pins.Envs[name]; named {
		return allows(pins, endpointID, dest)
	}
	for _, n := range t.AllowedEnvs {
		if n == name {
			return true
		}
	}
	for _, p := range t.AllowedEnvPrefixes {
		if p != "" && strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// forbiddenEnv names the variables no connection test may read, whatever the lists say.
func forbiddenEnv(name string) bool {
	return name == "LIBREDI_DATABASE_URL" || name == "DATABASE_URL" ||
		strings.HasPrefix(name, "CONNECTORS_API_SECRET") || strings.HasPrefix(name, "PG") ||
		strings.HasPrefix(name, "LIBREDI_MASTER_KEYS") || strings.HasPrefix(name, "LIBREDI_SEAL")
}

// allowedPath returns p with its symbolic links resolved when the result lies in one of
// the allowed folders (resolved too), and errPath otherwise. The resolved path is the
// one to open: a link inside an allowed folder that points elsewhere is refused. In a check of the
// configuration, it returns the path of the configuration that is p, and errPath when there is none.
func (t *Tester) allowedPath(p string) (string, error) {
	if t.configured != nil {
		for _, named := range t.configured {
			if named == p {
				return named, nil // never p itself: what is opened is not what is asked
			}
		}
		return "", errPath
	}
	if !filepath.IsAbs(p) {
		return "", errPath
	}
	resolved, err := resolve(p)
	if err != nil {
		return "", errPath
	}
	clean := filepath.Clean(resolved)
	if strings.Contains(clean, "..") {
		// A clean absolute path has no ".." element; a name that contains ".." is refused
		// rather than told apart from one.
		return "", errPath
	}
	for _, dir := range t.allowedDirs() {
		root, err := filepath.EvalSymlinks(dir)
		if err != nil || !filepath.IsAbs(root) {
			continue
		}
		root = filepath.Clean(root)
		if clean != root && !strings.HasPrefix(clean, root+string(filepath.Separator)) {
			continue
		}
		rel, err := filepath.Rel(root, clean)
		if err != nil || strings.Contains(rel, "..") {
			continue
		}
		// The path opened is built from the allowed folder, not taken from the request.
		return filepath.Join(root, rel), nil
	}
	return "", errPath
}

// resolve follows the symbolic links of p. A path that does not exist yet is resolved
// through its deepest existing parent, so that a missing folder inside an allowed one is
// reported as missing by the test, and one elsewhere is refused.
func resolve(p string) (string, error) {
	cur, rest := filepath.Clean(p), ""
	for {
		r, err := filepath.EvalSymlinks(cur)
		if err == nil {
			return filepath.Join(r, rest), nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		rest, cur = filepath.Join(filepath.Base(cur), rest), parent
	}
}

// allowFile replaces *p, when set, by its allowed resolved path.
func (t *Tester) allowFile(p *string) error {
	if *p == "" {
		return nil
	}
	resolved, err := t.allowedPath(*p)
	if err != nil {
		return err
	}
	*p = resolved
	return nil
}

// optionalPath is allowedPath for a setting that may be empty.
func (t *Tester) optionalPath(p string) (string, error) {
	if p == "" {
		return "", nil
	}
	return t.allowedPath(p)
}

// allowRef returns a copy of r whose file, if any, is allowed and resolved, for a test that
// connects to dest. The copy is what the test reads: never the reference as the request gave
// it.
func (t *Tester) allowRef(r secret.Ref, endpointID string, dest Destination) (secret.Ref, error) {
	if r.Env != "" && t.configured == nil && !t.envAllowed(r.Env, endpointID, dest) {
		return secret.Ref{}, errEnv
	}
	file, err := t.optionalPath(r.File)
	if err != nil {
		return secret.Ref{}, err
	}
	// A file an endpoint names is its secret: for a test of that endpoint only, under any of
	// its names.
	if file != "" && t.configured == nil {
		if pins, named := pinsOf(t.Pins.Files, file); named && !allows(pins, endpointID, dest) {
			return secret.Ref{}, errPath
		}
	}
	// A copy of the reference with its file replaced: a stored secret keeps what was opened.
	r.File = file
	return r, nil
}

// sftpConfig rebuilds c with its files allowed and resolved, for a test of the endpoint
// endpointID.
func (t *Tester) sftpConfig(c remote.SFTPConfig, endpointID string) (remote.SFTPConfig, error) {
	dest := sftpDestination(c)
	password, err := t.allowRef(c.Password, endpointID, dest)
	if err != nil {
		return remote.SFTPConfig{}, err
	}
	key, err := t.allowRef(c.PrivateKey, endpointID, dest)
	if err != nil {
		return remote.SFTPConfig{}, err
	}
	knownHosts, err := t.optionalPath(c.KnownHostsFile)
	if err != nil {
		return remote.SFTPConfig{}, err
	}
	return remote.SFTPConfig{Host: c.Host, Port: c.Port, User: c.User, Password: password, PrivateKey: key,
		HostKeyFingerprint: c.HostKeyFingerprint, KnownHostsFile: knownHosts,
		HostKeyAlgorithms: c.HostKeyAlgorithms, Timeout: c.Timeout}, nil
}

// ftpConfig rebuilds c with its files allowed and resolved, for a test of the endpoint
// endpointID.
func (t *Tester) ftpConfig(c remote.FTPConfig, endpointID string) (remote.FTPConfig, error) {
	password, err := t.allowRef(c.Password, endpointID, ftpDestination(c))
	if err != nil {
		return remote.FTPConfig{}, err
	}
	caFile, err := t.optionalPath(c.CAFile)
	if err != nil {
		return remote.FTPConfig{}, err
	}
	return remote.FTPConfig{Host: c.Host, Port: c.Port, User: c.User, Password: password, TLS: c.TLS,
		CAFile: caFile, Timeout: c.Timeout}, nil
}
