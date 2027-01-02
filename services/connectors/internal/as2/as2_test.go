package as2

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Keys are slow to make: one of each kind for all the tests.
var testKeys = sync.OnceValue(func() []*rsa.PrivateKey {
	keys := make([]*rsa.PrivateKey, 4)
	for i := range keys {
		keys[i], _ = rsa.GenerateKey(rand.Reader, 2048)
	}
	return keys
})

// certificate makes a self-signed test certificate with the nth test key.
func certificate(t *testing.T, n int, name string, from, to time.Time) *x509.Certificate {
	t.Helper()
	template := &x509.Certificate{SerialNumber: big.NewInt(int64(n + 1)), Subject: pkix.Name{CommonName: name + " AS2 test only"},
		NotBefore: from, NotAfter: to}
	der, err := x509.CreateCertificate(rand.Reader, template, template, testKeys()[n].Public(), testKeys()[n])
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func certificatePEM(c *x509.Certificate) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})
}

func keyPEM(t *testing.T, n int) []byte {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(testKeys()[n])
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

var testNow = time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC)

// held is a certificate valid for a year around testNow.
func held(t *testing.T, n int, environment, identifier, state string, ours bool) Certificate {
	t.Helper()
	k := Certificate{Environment: environment, Identifier: identifier, State: state, Ours: ours,
		X509: certificate(t, n, identifier, testNow.AddDate(0, -6, 0), testNow.AddDate(0, 6, 0))}
	if ours {
		k.Key = testKeys()[n]
	}
	return k
}

func testEndpoint() Endpoint {
	return Endpoint{ID: "12", Environment: "test", Name: "acme-as2", Partner: "7", Active: true,
		Settings: Settings{URL: "https://as2.acme.example/in", AS2From: "LIBREDI", AS2To: "ACME"}}
}

func folders(t *testing.T) Folders {
	t.Helper()
	dir := t.TempDir()
	return Folders{Exchange: filepath.Join(dir, "exchange"), Config: filepath.Join(dir, "config")}
}

// writeFile writes a file as the gateway does, its parents included.
func writeFile(t *testing.T, name string, content []byte) {
	t.Helper()
	if err := publish(filepath.Dir(name), filepath.Base(name), bytes.NewReader(content)); err != nil {
		t.Fatal(err)
	}
}

func writeJSON(t *testing.T, name string, v any) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, name, b)
}

func age(t *testing.T, name string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(name, at, at); err != nil {
		t.Fatal(err)
	}
}

func exists(name string) bool {
	_, err := os.Lstat(name)
	return err == nil
}

func listed(t *testing.T, folder string) []string {
	t.Helper()
	entries, err := os.ReadDir(folder)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, len(entries))
	for i, e := range entries {
		names[i] = e.Name()
	}
	return names
}

func TestPublishLeavesNothingHalfWritten(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := publish(dir, "file", contextReader{ctx, bytes.NewReader([]byte("x"))}); err == nil {
		t.Fatal("a file whose content cannot be read is published")
	}
	if names := listed(t, dir); len(names) != 0 {
		t.Errorf("left behind: %v", names)
	}
}

// The gateway writes in the same folders, and reads what partners send: what it leaves there is read as a
// file or not at all, and our files go into folders, not where a link of that name leads.
func TestTheSharedFoldersHoldFilesAndFoldersOnly(t *testing.T) {
	f := folders(t)
	elsewhere := t.TempDir()
	writeFile(t, filepath.Join(elsewhere, "secret.json"), []byte(`{"outcome":"delivered"}`))
	link := f.outcome(testKey[:32])
	writeFile(t, filepath.Join(f.outcomes(), "x"), nil)
	if err := os.Symlink(filepath.Join(elsewhere, "secret.json"), link); err != nil {
		t.Fatal(err)
	}
	if _, err := readSmall(link); err == nil {
		t.Error("a link is read")
	}
	pipe := filepath.Join(f.outcomes(), "pipe")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSmall(pipe); !errors.Is(err, errDamaged) { // and it does not wait for a writer
		t.Errorf("a pipe: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(f.outbox("12")), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, f.outbox("12")); err != nil {
		t.Fatal(err)
	}
	if err := publish(f.outbox("12"), "a.edi", strings.NewReader("UNA")); err == nil {
		t.Error("written through a link")
	}
	if left := listed(t, elsewhere); len(left) != 1 {
		t.Errorf("there: %v", left)
	}
}
