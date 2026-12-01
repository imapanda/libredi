package secret

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolve(t *testing.T) {
	env := func(name string) string { return map[string]string{"PW": "from-env"}[name] }
	if v, err := (Ref{Env: "PW"}).Resolve(env); err != nil || string(v) != "from-env" {
		t.Fatalf("env: %q, %v", v, err)
	}
	file := filepath.Join(t.TempDir(), "pw")
	if err := os.WriteFile(file, []byte("from-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if v, err := (Ref{File: file}).Resolve(env); err != nil || string(v) != "from-file" {
		t.Fatalf("file: %q, %v", v, err)
	}
	for _, bad := range []Ref{{}, {Env: "PW", File: file}, {Env: "UNSET"}, {File: file + ".missing"}} {
		if _, err := bad.Resolve(env); err == nil {
			t.Errorf("%+v resolved", bad)
		}
	}
}
