package conntest

import (
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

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

// allowedPath returns p with its symbolic links resolved when the result lies in one of
// the allowed folders (resolved too), and errPath otherwise. The resolved path is the
// one to open: a link inside an allowed folder that points elsewhere is refused.
func (t *Tester) allowedPath(p string) (string, error) {
	if !filepath.IsAbs(p) {
		return "", errPath
	}
	resolved, err := resolve(p)
	if err != nil {
		return "", errPath
	}
	for _, dir := range t.allowedDirs() {
		root, err := filepath.EvalSymlinks(dir)
		if err != nil || !filepath.IsAbs(root) {
			continue
		}
		if resolved == root || strings.HasPrefix(resolved, root+string(filepath.Separator)) {
			return resolved, nil
		}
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

// allowSecrets checks the files the secret references of a request name.
func (t *Tester) allowSecrets(refs ...*secret.Ref) error {
	for _, r := range refs {
		if err := t.allowFile(&r.File); err != nil {
			return err
		}
	}
	return nil
}
