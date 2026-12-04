// Package secret reads passwords and private keys from an environment variable or a file
// named by the configuration, so that no secret ever sits in a configuration or the repo.
package secret

import (
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
)

// Ref names where a secret lives: exactly one of Env or File.
type Ref struct {
	Env  string `json:"env,omitempty"`  // environment variable holding the secret
	File string `json:"file,omitempty"` // file holding the secret, for example a mounted Docker secret
}

// IsZero reports whether no source is set.
func (r Ref) IsZero() bool { return r.Env == "" && r.File == "" }

// Validate checks that exactly one source is set.
func (r Ref) Validate() error {
	if (r.Env == "") == (r.File == "") {
		return errors.New("secret: set exactly one of env or file")
	}
	return nil
}

// Resolve returns the secret. A trailing newline in a file is dropped. An empty secret is
// an error: it is always a configuration mistake.
func (r Ref) Resolve(getenv func(string) string) ([]byte, error) {
	if err := r.Validate(); err != nil {
		return nil, err
	}
	var value []byte
	if r.Env != "" {
		value = []byte(getenv(r.Env))
		if len(value) == 0 {
			return nil, fmt.Errorf("secret: environment variable %s is empty or unset", r.Env)
		}
		return value, nil
	}
	value, err := os.ReadFile(r.File)
	if err != nil {
		return nil, fmt.Errorf("secret: %w", err)
	}
	value = []byte(strings.TrimRight(string(value), "\r\n"))
	if len(value) == 0 {
		return nil, fmt.Errorf("secret: file %s is empty", r.File)
	}
	return value, nil
}

// EnvNames lists the environment variables the references in v name, at any depth of
// its structs, pointers, slices and maps: the variables a configuration already uses.
func EnvNames(v any) []string {
	seen := map[string]bool{}
	var walk func(reflect.Value)
	walk = func(x reflect.Value) {
		switch x.Kind() {
		case reflect.Pointer, reflect.Interface:
			if !x.IsNil() {
				walk(x.Elem())
			}
		case reflect.Struct:
			if r, ok := x.Interface().(Ref); ok {
				if r.Env != "" {
					seen[r.Env] = true
				}
				return
			}
			for i := range x.NumField() {
				if x.Type().Field(i).IsExported() {
					walk(x.Field(i))
				}
			}
		case reflect.Slice, reflect.Array:
			for i := range x.Len() {
				walk(x.Index(i))
			}
		case reflect.Map:
			for _, k := range x.MapKeys() {
				walk(x.MapIndex(k))
			}
		}
	}
	walk(reflect.ValueOf(v))
	names := make([]string, 0, len(seen))
	for n := range seen {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}
