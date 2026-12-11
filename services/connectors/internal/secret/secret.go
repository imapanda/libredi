// Package secret reads passwords and private keys from an environment variable, a file or
// the endpoint's sealed secrets in the database, as the configuration says, so that no secret
// ever sits in a configuration or the repo. sealed.go opens the sealed secrets.
package secret

import (
	"errors"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// FieldName is what the field of a stored secret looks like: password, privateKey, secret.
var FieldName = regexp.MustCompile(`^[a-z][a-zA-Z0-9-]{0,31}$`)

// Ref names where a secret lives: exactly one of Env, File or Stored.
type Ref struct {
	Env  string `json:"env,omitempty"`  // environment variable holding the secret
	File string `json:"file,omitempty"` // file holding the secret, for example a mounted Docker secret
	// Stored is the field of this endpoint's sealed secret, which the api stores in the
	// database (#397) and the connectors open at start-up (OpenStored). Only the
	// endpoints may use it.
	Stored string `json:"stored,omitempty"`
	// opened is the value of a stored secret, once opened. A pointer, so that a Ref stays
	// comparable and printing it shows an address, never the value; it is not exported, so
	// JSON never carries it.
	opened *[]byte
}

// IsZero reports whether no source is set.
func (r Ref) IsZero() bool { return r.Env == "" && r.File == "" && r.Stored == "" }

// Validate checks that exactly one source is set.
func (r Ref) Validate() error {
	n := 0
	for _, s := range []string{r.Env, r.File, r.Stored} {
		if s != "" {
			n++
		}
	}
	if n != 1 {
		return errors.New("secret: set exactly one of env, file or stored")
	}
	if r.Stored != "" && !FieldName.MatchString(r.Stored) {
		return errors.New("secret: stored must name a field such as password or privateKey")
	}
	return nil
}

// Resolve returns the secret. A trailing newline in a file is dropped. An empty secret is
// an error: it is always a configuration mistake.
func (r Ref) Resolve(getenv func(string) string) ([]byte, error) {
	if err := r.Validate(); err != nil {
		return nil, err
	}
	if r.Stored != "" {
		if r.opened == nil {
			return nil, fmt.Errorf("secret: the stored secret %q was not opened: the endpoint needs its \"id\", and the connectors a database and LIBREDI_MASTER_KEYS", r.Stored)
		}
		if len(*r.opened) == 0 {
			return nil, fmt.Errorf("secret: the stored secret %q is empty", r.Stored)
		}
		return slices.Clone(*r.opened), nil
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

// refType is the type of Ref.
var refType = reflect.TypeFor[Ref]()

// walkRefs calls fn on every Ref in v, at any depth of its structs, pointers, interfaces,
// slices, arrays and maps. A Ref in a map is passed with addr false: it cannot be changed.
func walkRefs(v reflect.Value, fn func(x reflect.Value, addressable bool)) {
	var walk func(x reflect.Value, inMap bool)
	walk = func(x reflect.Value, inMap bool) {
		switch x.Kind() {
		case reflect.Pointer, reflect.Interface:
			if !x.IsNil() {
				walk(x.Elem(), inMap)
			}
		case reflect.Struct:
			if x.Type() == refType {
				fn(x, !inMap && x.CanAddr())
				return
			}
			for i := range x.NumField() {
				if x.Type().Field(i).IsExported() {
					walk(x.Field(i), inMap)
				}
			}
		case reflect.Slice, reflect.Array:
			for i := range x.Len() {
				walk(x.Index(i), inMap)
			}
		case reflect.Map:
			for _, k := range x.MapKeys() {
				walk(x.MapIndex(k), true)
			}
		}
	}
	walk(v, false)
}

// StoredFields lists the fields of the stored secrets the references in v name (sorted, each
// once), at any depth.
func StoredFields(v any) []string {
	seen := map[string]bool{}
	walkRefs(reflect.ValueOf(v), func(x reflect.Value, _ bool) {
		if f := x.FieldByName("Stored").String(); f != "" {
			seen[f] = true
		}
	})
	fields := make([]string, 0, len(seen))
	for f := range seen {
		fields = append(fields, f)
	}
	sort.Strings(fields)
	return fields
}

// OpenStored opens every stored reference in v, a pointer, with open (called once per
// reference, with its field), and keeps the value in the reference for Resolve. A stored
// reference inside a map cannot be changed and is an error.
func OpenStored(v any, open func(field string) ([]byte, error)) error {
	rv := reflect.ValueOf(v)
	if rv.Kind() != reflect.Pointer || rv.IsNil() {
		return errors.New("secret: OpenStored needs a pointer")
	}
	var errs []error
	walkRefs(rv, func(x reflect.Value, addressable bool) {
		field := x.FieldByName("Stored").String()
		if field == "" {
			return
		}
		if !addressable {
			errs = append(errs, fmt.Errorf("secret: the stored secret %q is in a map, where it cannot be opened", field))
			return
		}
		value, err := open(field)
		if err != nil {
			errs = append(errs, fmt.Errorf("stored secret %q: %w", field, err))
			return
		}
		x.Addr().Interface().(*Ref).opened = &value
	})
	return errors.Join(errs...)
}

// WithStored is a reference to the stored secret field whose value is already open.
func WithStored(field string, value []byte) Ref {
	v := slices.Clone(value)
	return Ref{Stored: field, opened: &v}
}

// EnvNames lists the environment variables the references in v name, at any depth of
// its structs, pointers, slices and maps: the variables a configuration already uses.
func EnvNames(v any) []string {
	return refNames(v, func(r Ref) string { return r.Env })
}

// FileNames lists the files the references in v name, at any depth, as EnvNames does for
// variables.
func FileNames(v any) []string {
	return refNames(v, func(r Ref) string { return r.File })
}

// refNames lists the non-empty names pick gives of the references in v, at any depth of its
// structs, pointers, slices and maps, sorted and without repeats.
func refNames(v any, pick func(Ref) string) []string {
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
				if name := pick(r); name != "" {
					seen[name] = true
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
