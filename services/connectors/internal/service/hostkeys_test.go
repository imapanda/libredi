package service

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"net"
	"os"
	"path/filepath"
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
	srv := &ssh.ServerConfig{NoClientAuth: true}
	srv.AddHostKey(ec)
	srv.AddHostKey(ed)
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
	port := ln.Addr().(*net.TCPAddr).Port
	knownHosts := filepath.Join(t.TempDir(), "known_hosts")
	if err := os.WriteFile(knownHosts, []byte(knownhosts.Line([]string{ln.Addr().String()}, ed.PublicKey())+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sftp := func(fingerprint, file string) *remote.SFTPConfig {
		return &remote.SFTPConfig{Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "PW"},
			HostKeyFingerprint: fingerprint, KnownHostsFile: file}
	}
	targets, err := certTargets(&Config{Intake: &IntakeConfig{Environment: "test"}, Endpoints: []Endpoint{
		{Name: "fingerprint", SFTP: sftp(ssh.FingerprintSHA256(ed.PublicKey())+" (ED25519)", "")},
		{Name: "known-hosts", SFTP: sftp("", knownHosts)},
		{Name: "untyped", SFTP: sftp(ssh.FingerprintSHA256(ed.PublicKey()), "")},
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
		if changed := target.Endpoint == "untyped"; f.HostKeyChanged != changed {
			t.Errorf("%s: host key changed %v (presented %s), want %v", target.Endpoint, f.HostKeyChanged, f.HostKey, changed)
		}
		if target.Endpoint == "fingerprint" && target.HostKeyFingerprint != ssh.FingerprintSHA256(ed.PublicKey()) {
			t.Errorf("the target's fingerprint %q keeps the type", target.HostKeyFingerprint)
		}
	}
}
