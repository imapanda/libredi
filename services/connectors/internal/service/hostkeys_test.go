package service

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"

	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// The certificate check asks for the pinned key's type, as the transfers do, so a server that
// also has an ECDSA key is not reported as having changed its key (#595).
func TestTheCertificateCheckAsksForThePinnedKeyType(t *testing.T) {
	_, edPriv, _ := ed25519.GenerateKey(rand.Reader)
	ed, _ := ssh.NewSignerFromKey(edPriv)
	ecPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ec, _ := ssh.NewSignerFromKey(ecPriv)
	port := serveHostKeys(t, ec, ed)
	ecOnly := serveHostKeys(t, ec) // a server whose Ed25519 key is gone
	knownHosts := filepath.Join(t.TempDir(), "known_hosts")
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	if err := os.WriteFile(knownHosts, []byte(knownhosts.Line([]string{addr}, ed.PublicKey())+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sftp := func(port int, fingerprint, file string) *remote.SFTPConfig {
		return &remote.SFTPConfig{Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "PW"},
			HostKeyFingerprint: fingerprint, KnownHostsFile: file}
	}
	typed := ssh.FingerprintSHA256(ed.PublicKey()) + " (ED25519)"
	targets, err := certTargets(&Config{Intake: &IntakeConfig{Environment: "test"}, Endpoints: []Endpoint{
		{Name: "fingerprint", SFTP: sftp(port, typed, "")},
		{Name: "known-hosts", SFTP: sftp(port, "", knownHosts)},
		{Name: "untyped", SFTP: sftp(port, ssh.FingerprintSHA256(ed.PublicKey()), "")},
		{Name: "key-gone", SFTP: sftp(ecOnly, typed, "")},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range targets {
		f, err := certcheck.Probe(t.Context(), target, 5*time.Second)
		if err != nil {
			t.Fatalf("%s: %v", target.Endpoint, err)
		}
		// Without its type, the pin cannot say which key to ask for: Go asks for ECDSA first,
		// as the transfers do, and both refuse it.
		// A server without a key of the pinned type: the key it presents is read and refused.
		if changed := target.Endpoint == "untyped" || target.Endpoint == "key-gone"; f.HostKeyChanged != changed {
			t.Errorf("%s: host key changed %v (presented %s), want %v", target.Endpoint, f.HostKeyChanged, f.HostKey, changed)
		}
		if target.Endpoint == "fingerprint" && target.HostKeyFingerprint != ssh.FingerprintSHA256(ed.PublicKey()) {
			t.Errorf("the target's fingerprint %q keeps the type", target.HostKeyFingerprint)
		}
	}
}

// serveHostKeys serves SSH handshakes with these host keys, and returns the port.
func serveHostKeys(t *testing.T, keys ...ssh.Signer) int {
	t.Helper()
	srv := &ssh.ServerConfig{NoClientAuth: true}
	for _, k := range keys {
		srv.AddHostKey(k)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _, _, _ = ssh.NewServerConn(c, srv)
				_ = c.Close()
			}()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}
