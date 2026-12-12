package secret

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type vector struct {
	Context  string `json:"context"`
	Secret   string `json:"secret"`
	Sealed   string `json:"sealed"`
	SealedBy string `json:"sealedBy"`
}

// vectors reads contracts/secrets/vectors.json: CI checks out the whole repository and runs
// go test from services/connectors.
func vectors(t *testing.T) (string, []vector) {
	t.Helper()
	b, err := os.ReadFile("../../../../contracts/secrets/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		PrivateKeys string   `json:"privateKeys"`
		Vectors     []vector `json:"vectors"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	return f.PrivateKeys, f.Vectors
}

// underOlderKey is the vector sealed to the older key, test-1.
func underOlderKey(t *testing.T, vs []vector) vector {
	t.Helper()
	for _, v := range vs {
		if strings.HasPrefix(v.Sealed, "lsec2.test-1.") {
			return v
		}
	}
	t.Fatal("no vector under test-1")
	return vector{}
}

func testKeyring(t *testing.T) *Keyring {
	t.Helper()
	keys, _ := vectors(t)
	k, err := ParseKeyring(keys)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestVectorsOpen(t *testing.T) {
	k := testKeyring(t)
	_, vs := vectors(t)
	by := map[string]bool{}
	for _, v := range vs {
		got, err := k.Open(v.Context, v.Sealed)
		if err != nil || string(got) != v.Secret {
			t.Errorf("%s: %q, %v", v.Context, got, err)
		}
		by[v.SealedBy] = true
	}
	// Each implementation opens what the other sealed.
	if !by["typescript"] || !by["go"] {
		t.Errorf("vectors sealed by %v, want typescript and go", by)
	}
}

func TestThePublicKeyIsWhatTheApiSealsTo(t *testing.T) {
	b, err := os.ReadFile("../../../../contracts/secrets/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		PublicKey string `json:"publicKey"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if got := testKeyring(t).PublicKey(); got != f.PublicKey {
		t.Fatalf("PublicKey() = %s, want %s", got, f.PublicKey)
	}
}

func TestTheCurrentKeyKnowsItsPublicKey(t *testing.T) {
	k := testKeyring(t)
	line := k.PublicKey()
	id, encoded, _ := strings.Cut(line, ":")
	for _, same := range []string{line, " " + line + " ", id + ":" + strings.TrimRight(encoded, "=")} {
		if !k.MatchesPublicKey(same) {
			t.Errorf("%q does not match", same)
		}
	}
	other, err := ParseKeyring("x1:" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7, 8}, 16)))
	if err != nil {
		t.Fatal(err)
	}
	for _, wrong := range []string{"", id, "other:" + encoded, id + ":" + strings.Split(other.PublicKey(), ":")[1], id + ":@@@"} {
		if k.MatchesPublicKey(wrong) {
			t.Errorf("%q matches", wrong)
		}
	}
}

func TestAValueOfTheFormerFormatSaysToStoreItAgain(t *testing.T) {
	_, err := testKeyring(t).Open("endpoint:test:12:password", "lsec1.k1."+strings.Repeat("A", 80)+"."+strings.Repeat("A", 40))
	if CodeOf(err) != CodeMalformed || !strings.Contains(err.Error(), "store it again") {
		t.Errorf("%v", err)
	}
}

func TestALowOrderEphemeralKeyIsRefused(t *testing.T) {
	k := testKeyring(t)
	_, vs := vectors(t)
	parts := strings.Split(vs[0].Sealed, ".")
	order8, _ := hex.DecodeString("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800")
	for _, point := range [][]byte{make([]byte, 32), order8} {
		changed := strings.Join([]string{parts[0], parts[1], base64.RawURLEncoding.EncodeToString(point), parts[3]}, ".")
		if _, err := k.Open(vs[0].Context, changed); CodeOf(err) != CodeTampered {
			t.Errorf("%x: %v", point, err)
		}
	}
	public, _ := ecdh.X25519().NewPublicKey(order8)
	if _, err := SealTo("k1", public, "c", []byte("x")); CodeOf(err) != CodeBadKeyring {
		t.Errorf("sealed to a low-order key: %v", err)
	}
}

func TestVectorsWithAByteChangedAreRefused(t *testing.T) {
	k := testKeyring(t)
	_, vs := vectors(t)
	for _, v := range vs {
		for i := 0; i < len(v.Sealed); i++ {
			if v.Sealed[i] == '.' {
				continue
			}
			for _, repl := range []byte{'A', 'B'} {
				if v.Sealed[i] == repl {
					continue
				}
				changed := v.Sealed[:i] + string(repl) + v.Sealed[i+1:]
				if got, err := k.Open(v.Context, changed); err == nil {
					t.Fatalf("%s: byte %d changed to %c opened to %q", v.Context, i, repl, got)
				}
			}
		}
	}
}

func TestVectorsWithAnotherContextAreRefused(t *testing.T) {
	k := testKeyring(t)
	_, vs := vectors(t)
	for _, v := range vs {
		for _, c := range []string{v.Context + "x", "x" + v.Context, strings.ToUpper(v.Context), "a"} {
			if c == v.Context {
				continue
			}
			_, err := k.Open(c, v.Sealed)
			if CodeOf(err) != CodeTampered {
				t.Errorf("%s as %s: %v", v.Context, c, err)
			}
		}
	}
}

func TestKeyringRefusals(t *testing.T) {
	good := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1, 2, 3, 4}, 8))
	other := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5, 6, 7, 8}, 8))
	same := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	short := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1, 2, 3, 4}, 7))
	for name, value := range map[string]string{
		"empty":         "",
		"blank":         "  ",
		"no colon":      "a" + good,
		"no id":         ":" + good,
		"empty entry":   "a:" + good + ",",
		"upper case id": "A:" + good,
		"id too long":   strings.Repeat("a", 33) + ":" + good,
		"id dash start": "-a:" + good,
		"short key":     "a:" + short,
		"not base64":    "a:@@@@",
		"all same":      "a:" + same,
		"id twice":      "a:" + good + ",a:" + other,
		"same key":      "a:" + good + ",b:" + good,
		"no key":        "a:",
		"non canonical": "a:" + good[:len(good)-2] + "B=",
		"extra padding": "a:" + good + "==",
	} {
		k, err := ParseKeyring(value)
		if err == nil || CodeOf(err) != CodeBadKeyring || k != nil {
			t.Errorf("%s: %v, %v", name, k, err)
			continue
		}
		if strings.Contains(err.Error(), good) || strings.Contains(err.Error(), other) {
			t.Errorf("%s: the error shows a key: %v", name, err)
		}
	}
	k, err := ParseKeyring(" a : " + good + " , b-2:" + strings.TrimRight(other, "="))
	if err != nil || k.Current() != "a" {
		t.Fatalf("valid keyring: %v", err)
	}
}

func TestSealOpenRoundTrip(t *testing.T) {
	k := testKeyring(t)
	big := make([]byte, 10*1024)
	_, _ = rand.Read(big)
	for name, secret := range map[string][]byte{"empty": {}, "one byte": {0}, "text": []byte("pässword 🥖"), "10 KB": big} {
		sealed, err := k.Seal("endpoint:test:12:password", secret)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got, err := k.Open("endpoint:test:12:password", sealed)
		if err != nil || !bytes.Equal(got, secret) {
			t.Errorf("%s: %v", name, err)
		}
		if need, err := k.NeedsRewrap(sealed); err != nil || need {
			t.Errorf("%s: needs rewrap %v, %v", name, need, err)
		}
		// Another endpoint, another field, another environment: the value does not open there.
		for _, other := range []string{"endpoint:test:13:password", "endpoint:test:12:privateKey", "endpoint:production:12:password"} {
			if _, err := k.Open(other, sealed); CodeOf(err) != CodeTampered {
				t.Errorf("%s: %s: %v", name, other, err)
			}
		}
	}
	a, _ := k.Seal("c", []byte("same"))
	b, _ := k.Seal("c", []byte("same"))
	if a == b {
		t.Error("two seals of the same secret are equal")
	}
	for _, c := range []string{"", strings.Repeat("c", 513)} {
		if _, err := k.Seal(c, []byte("x")); err == nil {
			t.Errorf("context of %d characters sealed", len(c))
		}
		if _, err := k.Open(c, a); err == nil {
			t.Errorf("context of %d characters opened", len(c))
		}
	}
	if _, err := k.Seal(strings.Repeat("c", 512), []byte("x")); err != nil {
		t.Errorf("512 characters: %v", err)
	}
}

func TestRewrap(t *testing.T) {
	_, vs := vectors(t)
	old := underOlderKey(t, vs)
	keys, _ := vectors(t)
	k := testKeyring(t) // current: test-2
	need, err := k.NeedsRewrap(old.Sealed)
	if err != nil || !need {
		t.Fatalf("NeedsRewrap = %v, %v", need, err)
	}
	renewed, err := k.Rewrap(old.Context, old.Sealed)
	if err != nil || !strings.HasPrefix(renewed, "lsec2.test-2.") || renewed == old.Sealed {
		t.Fatalf("Rewrap: %v", err)
	}
	if need, _ := k.NeedsRewrap(renewed); need {
		t.Error("still needs a rewrap")
	}
	// It opens with only the new key.
	newOnly, err := ParseKeyring(strings.SplitN(keys, ",", 2)[0])
	if err != nil {
		t.Fatal(err)
	}
	if got, err := newOnly.Open(old.Context, renewed); err != nil || string(got) != old.Secret {
		t.Fatalf("with the new key only: %q, %v", got, err)
	}
	if _, err := newOnly.Open(old.Context, old.Sealed); CodeOf(err) != CodeUnknownKey || !strings.Contains(err.Error(), "test-1") {
		t.Fatalf("the old value without its key: %v", err)
	}
	// Already current: unchanged. Another context: refused.
	if same, err := k.Rewrap(old.Context, renewed); err != nil || same != renewed {
		t.Errorf("Rewrap of a current value: %v", err)
	}
	if _, err := k.Rewrap(old.Context+"x", old.Sealed); CodeOf(err) != CodeTampered {
		t.Errorf("Rewrap in another context: %v", err)
	}
}

func TestMalformedValues(t *testing.T) {
	k := testKeyring(t)
	_, vs := vectors(t)
	v := vs[0]
	parts := strings.Split(v.Sealed, ".")
	for name, sealed := range map[string]string{
		"empty":           "",
		"three parts":     strings.Join(parts[:3], "."),
		"five parts":      v.Sealed + ".x",
		"prefix":          "lsec1." + strings.Join(parts[1:], "."),
		"bad key id":      "lsec2.UP." + parts[2] + "." + parts[3],
		"ephemeral short": strings.Join([]string{parts[0], parts[1], parts[2][:40], parts[3]}, "."),
		"padding":         strings.Join([]string{parts[0], parts[1], parts[2] + "=", parts[3]}, "."),
		"standard chars":  strings.Join([]string{parts[0], parts[1], strings.ReplaceAll(parts[2], "_", "/"), parts[3]}, "."),
		"data too short":  strings.Join([]string{parts[0], parts[1], parts[2], "AAAA"}, "."),
		"empty data":      strings.Join([]string{parts[0], parts[1], parts[2], ""}, "."),
		"newline":         strings.Join([]string{parts[0], parts[1], parts[2][:4] + "\n" + parts[2][4:], parts[3]}, "."),
	} {
		if _, err := k.Open(v.Context, sealed); CodeOf(err) != CodeMalformed {
			t.Errorf("%s: %v", name, err)
		}
		if _, err := k.NeedsRewrap(sealed); err == nil {
			t.Errorf("%s: NeedsRewrap accepted it", name)
		}
	}
}

func TestUnknownKeyNamesTheKeyAndNothingElse(t *testing.T) {
	_, vs := vectors(t)
	v := underOlderKey(t, vs)
	other, err := ParseKeyring("zz:" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1, 2, 3}, 11)[:32]))
	if err != nil {
		t.Fatal(err)
	}
	_, err = other.Open(v.Context, v.Sealed)
	if CodeOf(err) != CodeUnknownKey || !strings.Contains(err.Error(), "test-1") {
		t.Fatalf("%v", err)
	}
}

func TestNoErrorShowsASecretOrAKey(t *testing.T) {
	keys, vs := vectors(t)
	k := testKeyring(t)
	var shown []string
	for _, e := range strings.Split(keys, ",") {
		shown = append(shown, strings.SplitN(e, ":", 2)[1])
	}
	for _, v := range vs {
		shown = append(shown, v.Sealed)
		if v.Secret != "" {
			shown = append(shown, v.Secret)
		}
	}
	var errs []error
	for _, v := range vs {
		_, e1 := k.Open(v.Context+"x", v.Sealed)
		_, e2 := k.Open(v.Context, v.Sealed[:len(v.Sealed)-3]+"AAA")
		_, e3 := k.Open(v.Context, strings.Replace(v.Sealed, "lsec2.test-", "lsec2.nope-", 1))
		_, e4 := k.Rewrap(v.Context+"x", v.Sealed)
		errs = append(errs, e1, e2, e3, e4)
	}
	_, e := ParseKeyring("a:" + keys)
	errs = append(errs, e)
	_, e = ParseKeyring(keys + "," + keys)
	errs = append(errs, e)
	for _, err := range errs {
		if err == nil {
			continue
		}
		for _, s := range shown {
			if strings.Contains(err.Error(), s) {
				t.Errorf("error %q shows %q", err, s)
			}
		}
	}
}
