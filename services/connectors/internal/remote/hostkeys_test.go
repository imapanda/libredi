package remote

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"

	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// startTwoKeys serves an in-memory SFTP server with an ECDSA and an Ed25519 host key, as a
// stock OpenSSH server has, and returns a configuration without its pin, and both keys.
func startTwoKeys(t *testing.T) (SFTPConfig, ssh.PublicKey, ssh.PublicKey) {
	t.Helper()
	_, edKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ed, err := ssh.NewSignerFromKey(edKey)
	if err != nil {
		t.Fatal(err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ec, err := ssh.NewSignerFromKey(ecKey)
	if err != nil {
		t.Fatal(err)
	}
	return serveKeys(t, ec, ed), ed.PublicKey(), ec.PublicKey()
}

// serveKeys serves an in-memory SFTP server with these host keys.
func serveKeys(t *testing.T, keys ...ssh.Signer) SFTPConfig {
	t.Helper()
	config := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
		if c.User() == "edi" && string(pass) == testPassword {
			return nil, nil
		}
		return nil, errors.New("denied")
	}}
	for _, k := range keys {
		config.AddHostKey(k)
	}
	mem := sftp.InMemHandler()
	handlers := sftp.Handlers{FileGet: mem.FileGet, FilePut: mem.FilePut, FileCmd: mem.FileCmd, FileList: mem.FileList}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go serveSSH(conn, config, serveSFTP(handlers))
		}
	}()
	return SFTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi",
		Password: secret.Ref{Env: "TEST_PASSWORD"}, Timeout: connconfig.Duration(5 * time.Second)}
}

func connect(t *testing.T, cfg SFTPConfig) error {
	t.Helper()
	dial, err := cfg.Dialer(testEnv)
	if err != nil {
		return err
	}
	s, err := dial(t.Context())
	if err != nil {
		return classify(err)
	}
	return s.Close()
}

func knownHostsFile(t *testing.T, cfg SFTPConfig, keys ...ssh.PublicKey) string {
	t.Helper()
	var lines []string
	for _, k := range keys {
		lines = append(lines, knownhosts.Line([]string{cfg.addr()}, k))
	}
	path := filepath.Join(t.TempDir(), "known_hosts")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// The client asks the server for the pinned key's type, so a server that also has an ECDSA
// key presents the Ed25519 key a partner gives (#595).
func TestAServerWithTwoHostKeysPresentsThePinnedOne(t *testing.T) {
	cfg, ed, ec := startTwoKeys(t)
	_, otherKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	other, err := ssh.NewPublicKey(otherKey.Public())
	if err != nil {
		t.Fatal(err)
	}
	pinned := func(fingerprint string, algorithms ...string) SFTPConfig {
		c := cfg
		c.HostKeyFingerprint, c.HostKeyAlgorithms = fingerprint, algorithms
		return c
	}
	known := func(keys ...ssh.PublicKey) SFTPConfig {
		c := cfg
		c.KnownHostsFile = knownHostsFile(t, cfg, keys...)
		return c
	}
	for name, c := range map[string]SFTPConfig{
		"an Ed25519 fingerprint with its type":              pinned(ssh.FingerprintSHA256(ed) + " (ED25519)"),
		"the line ssh-keygen -l prints for the Ed25519 key": pinned("256 " + ssh.FingerprintSHA256(ed) + " root@sftp.partner.test (ED25519)"),
		"an ECDSA fingerprint with its type":                pinned(ssh.FingerprintSHA256(ec) + " (ECDSA)"),
		"an ECDSA fingerprint without its type":             pinned(ssh.FingerprintSHA256(ec)),
		"an Ed25519 fingerprint and hostKeyAlgorithms":      pinned(ssh.FingerprintSHA256(ed), ssh.KeyAlgoED25519),
		"known_hosts with the Ed25519 line":                 known(ed),
		"known_hosts with the ECDSA line":                   known(ec),
		"known_hosts with both lines":                       known(ec, ed),
	} {
		if err := connect(t, c); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}

	// A key that is not the pinned one is refused for good, and the error names the type
	// presented, so a fingerprint without its type tells what to add.
	for name, c := range map[string]SFTPConfig{
		"an Ed25519 fingerprint without its type": pinned(ssh.FingerprintSHA256(ed)),
		"another key's fingerprint":               pinned(ssh.FingerprintSHA256(other) + " (ED25519)"),
		"known_hosts with another key":            known(other),
	} {
		err := connect(t, c)
		if !errors.Is(err, ErrHostKey) || !retry.IsPermanent(err) || !strings.Contains(err.Error(), "(") {
			t.Errorf("%s: %v, want a permanent ErrHostKey naming the key type", name, err)
		}
	}
	if err := connect(t, pinned(ssh.FingerprintSHA256(ed))); !strings.Contains(err.Error(), "(ECDSA)") {
		t.Errorf("an Ed25519 pin without its type: %v, want the ECDSA key named", err)
	}

	// A server that has no key of the pinned type any more: its keys changed, refused for good.
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ecOnly, err := ssh.NewSignerFromKey(ecKey)
	if err != nil {
		t.Fatal(err)
	}
	changed := serveKeys(t, ecOnly)
	changed.HostKeyFingerprint = ssh.FingerprintSHA256(ed) + " (ED25519)"
	if err := connect(t, changed); !errors.Is(err, ErrHostKey) || !retry.IsPermanent(err) {
		t.Errorf("a server without a key of the pinned type: %v, want a permanent ErrHostKey", err)
	}
}

func TestTheHostKeyPin(t *testing.T) {
	cfg, ed, ec := startTwoKeys(t)
	cfg.KnownHostsFile = knownHostsFile(t, cfg, ec, ed)
	pin, err := cfg.HostKeyPin()
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{ssh.KeyAlgoED25519, ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521}; strings.Join(pin.Algorithms, ",") != strings.Join(want, ",") {
		t.Errorf("known_hosts: %v, want %v", pin.Algorithms, want)
	}
	cfg.Host = "sftp.unknown.test" // not in the file: Go's default order
	if pin, err = cfg.HostKeyPin(); err != nil || pin.Algorithms != nil {
		t.Errorf("a host known_hosts does not have: %v %v", pin.Algorithms, err)
	}
	// Port 22, written as the bare host name, and a hashed host name.
	file := filepath.Join(t.TempDir(), "known_hosts")
	lines := knownhosts.Line([]string{"sftp.partner.test"}, ed) + "\n" +
		knownhosts.Line([]string{knownhosts.HashHostname("sftp.hashed.test")}, ec) + "\n"
	if err := os.WriteFile(file, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	for host, want := range map[string]string{
		"sftp.partner.test": ssh.KeyAlgoED25519,
		"sftp.hashed.test":  strings.Join([]string{ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521}, ","),
	} {
		c := SFTPConfig{Host: host, KnownHostsFile: file}
		if pin, err := c.HostKeyPin(); err != nil || strings.Join(pin.Algorithms, ",") != want {
			t.Errorf("%s: %v %v, want %s", host, pin.Algorithms, err, want)
		}
	}

	for in, want := range map[string]string{
		"SHA256:abc":                        "SHA256:abc ",
		" SHA256:abc (ED25519) ":            "SHA256:abc ssh-ed25519",
		"SHA256:abc (rsa)":                  "SHA256:abc rsa-sha2-512,rsa-sha2-256",
		"3072 SHA256:abc root@host (RSA)":   "SHA256:abc rsa-sha2-512,rsa-sha2-256",
		"256 SHA256:abc no comment (ECDSA)": "SHA256:abc ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521",
	} {
		fingerprint, algorithms, err := parseFingerprint(in)
		if got := fingerprint + " " + strings.Join(algorithms, ","); err != nil || got != want {
			t.Errorf("%q: %q %v, want %q", in, got, err, want)
		}
	}
	bad := SFTPConfig{Host: "h", User: "u", Password: secret.Ref{Env: "P"}, HostKeyFingerprint: "SHA256:abc (DSA)"}
	if err := bad.Validate(); err == nil || !strings.Contains(err.Error(), "unknown key type") {
		t.Errorf("a DSA pin: %v", err)
	}
	for _, pin := range []string{"MD5:16:27:ac:a5", "abc", "SHA256: (ED25519)"} {
		bad.HostKeyFingerprint = pin
		if err := bad.Validate(); err == nil || !strings.Contains(err.Error(), "SHA-256 fingerprint") {
			t.Errorf("%q: %v", pin, err)
		}
	}
	// The configured algorithms win.
	bad.HostKeyFingerprint, bad.HostKeyAlgorithms = "SHA256:abc (ED25519)", []string{ssh.KeyAlgoECDSA256}
	if pin, err := bad.HostKeyPin(); err != nil || strings.Join(pin.Algorithms, ",") != ssh.KeyAlgoECDSA256 || pin.Fingerprint != "SHA256:abc" {
		t.Errorf("hostKeyAlgorithms: %+v %v", pin, err)
	}
}
