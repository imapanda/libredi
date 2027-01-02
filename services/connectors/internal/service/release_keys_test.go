package service

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// Every key that the last release knew is still one: the files of release_test.go use some of them only, and a
// file with a key that is gone is refused. To write the keys of a release, from a checkout of it:
//
//	LIBREDI_CAPTURE_KEYS=<file> go test -run KeysOfTheLastRelease ./internal/service
func TestConfigurationKeysOfTheLastRelease(t *testing.T) {
	now := configurationKeys(reflect.TypeFor[Config](), "", nil)
	if len(now) < 50 {
		t.Fatalf("only %d keys are found: %v", len(now), now)
	}
	if path := os.Getenv("LIBREDI_CAPTURE_KEYS"); path != "" {
		if err := os.WriteFile(path, []byte(strings.Join(now, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	text, err := os.ReadFile(filepath.Join("testdata", "release", "keys.txt"))
	if err != nil {
		t.Fatal(err)
	}
	// The keys that a person decided to refuse since, and the upgrade note that says so.
	accepted := map[string]string{}
	for _, key := range strings.Fields(string(text)) {
		if !slices.Contains(now, key) && accepted[key] == "" {
			t.Errorf("the key %s of the last release is refused now: read it still, with a warning (docs/compatibility.md), or accept it here", key)
		}
	}
}

// configurationKeys lists the JSON keys of a type, those of its parts included: `endpoints[].sftp.host`.
func configurationKeys(t reflect.Type, at string, keys []string) []string {
	switch t.Kind() {
	case reflect.Pointer:
		return configurationKeys(t.Elem(), at, keys)
	case reflect.Slice:
		return configurationKeys(t.Elem(), at+"[]", keys)
	case reflect.Map:
		return configurationKeys(t.Elem(), at+".*", keys)
	case reflect.Struct:
		for field := range t.Fields() {
			name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
			if name == "-" || !field.IsExported() {
				continue
			}
			if field.Anonymous && name == "" {
				keys = configurationKeys(field.Type, at, keys)
				continue
			}
			if name == "" {
				name = field.Name
			}
			key := strings.TrimPrefix(at+"."+name, ".")
			keys = configurationKeys(field.Type, key, append(keys, key))
		}
	}
	slices.Sort(keys)
	return slices.Compact(keys)
}
