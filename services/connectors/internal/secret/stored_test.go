package secret

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestStoredRefValidate(t *testing.T) {
	for ref, ok := range map[Ref]bool{
		{Stored: "password"}:              true,
		{Stored: "privateKey"}:            true,
		{Stored: "a-b"}:                   true,
		{Stored: "Password"}:              false,
		{Stored: "1abc"}:                  false,
		{Stored: "a b"}:                   false,
		{Stored: strings.Repeat("a", 33)}: false,
		{Stored: "password", Env: "X"}:    false,
		{Stored: "password", File: "/x"}:  false,
		{Env: "X", File: "/x"}:            false,
		{}:                                false,
	} {
		if err := ref.Validate(); (err == nil) != ok {
			t.Errorf("%+v: %v", ref, err)
		}
	}
	if (Ref{Stored: "password"}).IsZero() || !(Ref{}).IsZero() {
		t.Error("IsZero ignores Stored")
	}
}

func TestAnOpenedRefNeverShowsItsValue(t *testing.T) {
	const value = "hunter2-very-secret"
	r := WithStored("password", []byte(value))
	for name, out := range map[string]string{
		"v":      fmt.Sprintf("%v", r),
		"+v":     fmt.Sprintf("%+v", r),
		"#v":     fmt.Sprintf("%#v", r),
		"ptr v":  fmt.Sprintf("%v", &r),
		"nested": fmt.Sprintf("%+v %#v", struct{ P Ref }{r}, []Ref{r}),
	} {
		if strings.Contains(out, value) || strings.Contains(out, "104 117") {
			t.Errorf("%s shows the value: %s", name, out)
		}
	}
	b, err := json.Marshal(r)
	if err != nil || strings.Contains(string(b), value) || string(b) != `{"stored":"password"}` {
		t.Errorf("json: %s, %v", b, err)
	}
	if got, err := r.Resolve(nil); err != nil || string(got) != value {
		t.Fatalf("Resolve: %q, %v", got, err)
	}
	// Resolve gives a copy: changing it does not change the secret.
	got, _ := r.Resolve(nil)
	got[0] = 'X'
	if again, _ := r.Resolve(nil); string(again) != value {
		t.Error("Resolve shares the stored bytes")
	}
	if r != r { //nolint:staticcheck // Ref must be comparable
		t.Error("not comparable")
	}
}

func TestAStoredRefThatWasNotOpenedDoesNotResolve(t *testing.T) {
	_, err := (Ref{Stored: "password"}).Resolve(func(string) string { return "x" })
	if err == nil || !strings.Contains(err.Error(), `"password" was not opened`) {
		t.Fatalf("%v", err)
	}
	if _, err := WithStored("password", nil).Resolve(nil); err == nil {
		t.Error("an empty stored secret resolved")
	}
}

type deep struct {
	Password Ref
	Key      *Ref
}

func TestOpenStoredAtDepth(t *testing.T) {
	v := struct {
		A     Ref
		List  []deep
		Ptr   *deep
		Arr   [1]Ref
		Iface any
		Env   Ref
		none  Ref
	}{
		A:     Ref{Stored: "password"},
		List:  []deep{{Password: Ref{Stored: "password"}, Key: &Ref{Stored: "privateKey"}}, {Password: Ref{Env: "PW"}}},
		Ptr:   &deep{Key: &Ref{Stored: "secret"}},
		Arr:   [1]Ref{{Stored: "secret"}},
		Iface: &deep{Password: Ref{Stored: "password"}},
		Env:   Ref{Env: "PW"},
		none:  Ref{Stored: "ignored"},
	}
	want := []string{"password", "privateKey", "secret"}
	if got := StoredFields(&v); !reflect.DeepEqual(got, want) {
		t.Fatalf("StoredFields = %v", got)
	}
	if got := StoredFields(v); !reflect.DeepEqual(got, want) {
		t.Fatalf("StoredFields of a value = %v", got)
	}
	calls := map[string]int{}
	err := OpenStored(&v, func(field string) ([]byte, error) {
		calls[field]++
		return []byte("value-of-" + field), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if calls["password"] != 3 || calls["privateKey"] != 1 || calls["secret"] != 2 {
		t.Errorf("calls = %v", calls)
	}
	for name, r := range map[string]Ref{"A": v.A, "list password": v.List[0].Password, "list key": *v.List[0].Key,
		"ptr": *v.Ptr.Key, "array": v.Arr[0], "interface": v.Iface.(*deep).Password} {
		got, err := r.Resolve(nil)
		if err != nil || !strings.HasPrefix(string(got), "value-of-") {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
	if _, err := v.Env.Resolve(func(string) string { return "e" }); err != nil {
		t.Error(err)
	}
	if got := EnvNames(&v); !reflect.DeepEqual(got, []string{"PW"}) {
		t.Errorf("EnvNames = %v", got)
	}
}

func TestOpenStoredErrors(t *testing.T) {
	fail := func(string) ([]byte, error) { return nil, errors.New("boom") }
	r := Ref{Stored: "password"}
	if err := OpenStored(r, fail); err == nil {
		t.Error("a non-pointer was accepted")
	}
	if err := OpenStored((*Ref)(nil), fail); err == nil {
		t.Error("a nil pointer was accepted")
	}
	err := OpenStored(&r, fail)
	if err == nil || !strings.Contains(err.Error(), `"password"`) || !strings.Contains(err.Error(), "boom") {
		t.Errorf("%v", err)
	}
	if _, rerr := r.Resolve(nil); rerr == nil {
		t.Error("a failed opening resolved")
	}
	m := struct{ ByName map[string]Ref }{map[string]Ref{"a": {Stored: "password"}}}
	called := false
	err = OpenStored(&m, func(string) ([]byte, error) { called = true; return []byte("x"), nil })
	if err == nil || called || !strings.Contains(err.Error(), "map") {
		t.Errorf("map: %v, called %v", err, called)
	}
	if got := StoredFields(m); !reflect.DeepEqual(got, []string{"password"}) {
		t.Errorf("StoredFields in a map = %v", got)
	}
	// Refs that are not stored are left alone.
	if err := OpenStored(&struct{ E Ref }{Ref{Env: "X"}}, fail); err != nil {
		t.Error(err)
	}
}
