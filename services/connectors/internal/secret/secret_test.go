package secret

import (
	"os"
	"path/filepath"
	"strings"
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

func TestEnvNamesFindsTheVariablesAtAnyDepth(t *testing.T) {
	type inner struct {
		Password Ref
		Key      *Ref
	}
	v := struct {
		A     Ref
		List  []inner
		ByKey map[string]Ref
		File  Ref
		none  Ref
	}{
		A:     Ref{Env: "A_PASSWORD"},
		List:  []inner{{Password: Ref{Env: "B_PASSWORD"}, Key: &Ref{Env: "A_PASSWORD"}}, {}},
		ByKey: map[string]Ref{"x": {Env: "C_SECRET"}},
		File:  Ref{File: "/run/secrets/x"},
		none:  Ref{Env: "UNEXPORTED"},
	}
	got := strings.Join(EnvNames(v), ",")
	if got != "A_PASSWORD,B_PASSWORD,C_SECRET" {
		t.Fatalf("EnvNames = %s", got)
	}
	_ = v.none
}
