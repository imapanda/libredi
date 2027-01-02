package remote

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	ftpserver "github.com/fclairamb/ftpserverlib"
	"github.com/pkg/sftp"
	"github.com/spf13/afero"
	"golang.org/x/crypto/ssh"

	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

const testPassword = "not-a-real-password"

func testEnv(name string) string {
	if name == "TEST_PASSWORD" {
		return testPassword
	}
	return ""
}

// faults wraps the in-memory SFTP handlers to inject failures.
type faults struct {
	sftp.FileWriter
	sftp.FileCmder
	failWrites     atomic.Int32 // fail this many file opens for writing
	loseRenameAcks atomic.Int32 // rename, then report a failure, this many times
	failRenames    atomic.Int32 // fail this many renames without renaming
}

func (f *faults) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	if f.failWrites.Add(-1) >= 0 {
		return nil, errors.New("injected write failure")
	}
	return f.FileWriter.Filewrite(r)
}

func (f *faults) Filecmd(r *sftp.Request) error {
	if r.Method == "Rename" && f.failRenames.Add(-1) >= 0 {
		return errors.New("injected rename failure")
	}
	err := f.FileCmder.Filecmd(r)
	if err == nil && r.Method == "Rename" && f.loseRenameAcks.Add(-1) >= 0 {
		return errors.New("injected lost reply")
	}
	return err
}

// startSFTP serves an in-memory SFTP server on 127.0.0.1 and returns a configuration
// that trusts its host key.
func startSFTP(t *testing.T) (SFTPConfig, *faults) {
	t.Helper()
	mem := sftp.InMemHandler()
	f := &faults{FileWriter: mem.FilePut, FileCmder: mem.FileCmd}
	return startSFTPWith(t, sftp.Handlers{FileGet: mem.FileGet, FilePut: f, FileCmd: f, FileList: mem.FileList}), f
}

// startSFTPWith is startSFTP over other handlers.
func startSFTPWith(t *testing.T, handlers sftp.Handlers) SFTPConfig {
	t.Helper()
	return startSSHWith(t, serveSFTP(handlers))
}

// serveSFTP is the sftp subsystem over handlers.
func serveSFTP(handlers sftp.Handlers) func(ssh.Channel) {
	return func(ch ssh.Channel) {
		server := sftp.NewRequestServer(ch, handlers)
		_ = server.Serve()
		_ = server.Close()
	}
}

// startSSHWith is an SSH server whose sftp subsystem is serve.
func startSSHWith(t *testing.T, serve func(ssh.Channel)) SFTPConfig {
	t.Helper()
	_, hostKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
		if c.User() == "edi" && string(pass) == testPassword {
			return nil, nil
		}
		return nil, errors.New("denied")
	}}
	config.AddHostKey(signer)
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
			go serveSSH(conn, config, serve)
		}
	}()
	port := ln.Addr().(*net.TCPAddr).Port
	return SFTPConfig{
		Host: "127.0.0.1", Port: port, User: "edi", Password: secret.Ref{Env: "TEST_PASSWORD"},
		HostKeyFingerprint: ssh.FingerprintSHA256(signer.PublicKey()), Timeout: connconfig.Duration(5 * time.Second),
	}
}

func serveSSH(conn net.Conn, config *ssh.ServerConfig, serve func(ssh.Channel)) {
	_, chans, reqs, err := ssh.NewServerConn(conn, config)
	if err != nil {
		return
	}
	go ssh.DiscardRequests(reqs)
	for nc := range chans {
		if nc.ChannelType() != "session" {
			_ = nc.Reject(ssh.UnknownChannelType, "session only")
			continue
		}
		ch, requests, err := nc.Accept()
		if err != nil {
			return
		}
		go func() {
			for req := range requests {
				ok := req.Type == "subsystem" && len(req.Payload) > 4 && string(req.Payload[4:]) == "sftp"
				_ = req.Reply(ok, nil)
				if ok {
					serve(ch)
				}
			}
		}()
	}
}

type ftpDriver struct {
	fs  afero.Fs
	tls *tls.Config
}

func (d *ftpDriver) GetSettings() (*ftpserver.Settings, error) {
	return &ftpserver.Settings{ListenAddr: "127.0.0.1:0", TLSRequired: ftpserver.MandatoryEncryption}, nil
}
func (d *ftpDriver) ClientConnected(ftpserver.ClientContext) (string, error) { return "test", nil }
func (d *ftpDriver) ClientDisconnected(ftpserver.ClientContext)              {}
func (d *ftpDriver) GetTLSConfig() (*tls.Config, error)                      { return d.tls, nil }
func (d *ftpDriver) AuthUser(_ ftpserver.ClientContext, user, pass string) (ftpserver.ClientDriver, error) {
	if user == "edi" && pass == testPassword {
		return d.fs, nil
	}
	return nil, errors.New("denied")
}

// startFTPS serves an in-memory FTP server that requires explicit TLS, with a fresh
// certificate for 127.0.0.1 written as the CA file of the returned configuration.
func startFTPS(t *testing.T) (FTPConfig, afero.Fs) {
	t.Helper()
	fs := afero.NewMemMapFs()
	return startFTPSOn(t, fs), fs
}

// startFTPSOn is startFTPS over the files of fs.
func startFTPSOn(t *testing.T, fs afero.Fs) FTPConfig {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "127.0.0.1"},
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	caFile := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	driver := &ftpDriver{fs: fs, tls: &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12,
	}}
	server := ftpserver.NewFtpServer(driver)
	if err := server.Listen(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve() }()
	t.Cleanup(func() { _ = server.Stop() })
	_, port, _ := net.SplitHostPort(server.Addr())
	p, _ := strconv.Atoi(port)
	return FTPConfig{
		Host: "127.0.0.1", Port: p, User: "edi", Password: secret.Ref{Env: "TEST_PASSWORD"}, CAFile: caFile,
		Timeout: connconfig.Duration(5 * time.Second),
	}
}
