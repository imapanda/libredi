package remote

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"

	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// SFTPConfig describes an SFTP endpoint. The server's host key is always checked: set
// HostKeyFingerprint or KnownHostsFile.
//
// A server has host keys of several types, and presents the one of the first type the client
// asks for. So the client asks for the pinned key's type: the one HostKeyFingerprint names
// ("SHA256:... (ED25519)", as ssh-keygen -l prints it), or those of KnownHostsFile's lines for
// the host. HostKeyAlgorithms, when set, is asked for instead.
type SFTPConfig struct {
	Host               string     `json:"host"`
	Port               int        `json:"port,omitempty"` // 22 when zero
	User               string     `json:"user"`
	Password           secret.Ref `json:"password,omitzero"`
	PrivateKey         secret.Ref `json:"privateKey,omitzero"` // PEM or OpenSSH private key
	HostKeyFingerprint string     `json:"hostKeyFingerprint,omitempty"`
	KnownHostsFile     string     `json:"knownHostsFile,omitempty"`
	// HostKeyAlgorithms limits the host key types accepted, for example ["ssh-ed25519"],
	// so the server presents the pinned key's type. Taken from the pinned key when empty.
	HostKeyAlgorithms []string `json:"hostKeyAlgorithms,omitempty"`
	// Timeout bounds the connection and the handshake, and is the idle timeout of every
	// read and write afterwards; 30 s when zero.
	Timeout config.Duration `json:"timeout,omitempty"`
}

// Validate checks the configuration without reading any secret.
func (c SFTPConfig) Validate() error {
	var errs []error
	if c.Host == "" {
		errs = append(errs, errors.New("host is required"))
	}
	if c.Port < 0 || c.Port > 65535 {
		errs = append(errs, fmt.Errorf("port %d is out of range", c.Port))
	}
	if c.User == "" {
		errs = append(errs, errors.New("user is required"))
	}
	if c.Password.IsZero() && c.PrivateKey.IsZero() {
		errs = append(errs, errors.New("set a password or a private key"))
	}
	for _, s := range []secret.Ref{c.Password, c.PrivateKey} {
		if !s.IsZero() {
			errs = append(errs, s.Validate())
		}
	}
	if (c.HostKeyFingerprint == "") == (c.KnownHostsFile == "") {
		errs = append(errs, errors.New("set exactly one of hostKeyFingerprint or knownHostsFile: the host key is always verified"))
	}
	if _, _, err := parseFingerprint(c.HostKeyFingerprint); err != nil {
		errs = append(errs, err)
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("sftp %s: %w", c.Host, err)
	}
	return nil
}

// ClientConfig validates the configuration, reads its secrets and returns the SSH client
// configuration, host key verification included, and the address to dial.
func (c SFTPConfig) ClientConfig(getenv func(string) string) (*ssh.ClientConfig, string, error) {
	if err := c.Validate(); err != nil {
		return nil, "", err
	}
	sshConfig := &ssh.ClientConfig{User: c.User, Timeout: time.Duration(c.Timeout)}
	if sshConfig.Timeout == 0 {
		sshConfig.Timeout = 30 * time.Second
	}
	if !c.PrivateKey.IsZero() {
		pem, err := c.PrivateKey.Resolve(getenv)
		if err != nil {
			return nil, "", err
		}
		signer, err := ssh.ParsePrivateKey(pem)
		if err != nil {
			return nil, "", fmt.Errorf("sftp %s: private key: %w", c.Host, err)
		}
		sshConfig.Auth = append(sshConfig.Auth, ssh.PublicKeys(signer))
	}
	if !c.Password.IsZero() {
		password, err := c.Password.Resolve(getenv)
		if err != nil {
			return nil, "", err
		}
		sshConfig.Auth = append(sshConfig.Auth, ssh.Password(string(password)))
	}
	addr := c.addr()
	pin, err := c.HostKeyPin()
	if err != nil {
		return nil, "", err
	}
	sshConfig.HostKeyAlgorithms = pin.Algorithms
	if c.KnownHostsFile != "" {
		sshConfig.HostKeyCallback = knownHostKey(pin.known)
	} else {
		sshConfig.HostKeyCallback = pinnedHostKey(pin.Fingerprint)
	}
	return sshConfig, addr, nil
}

func (c SFTPConfig) addr() string {
	port := c.Port
	if port == 0 {
		port = 22
	}
	return net.JoinHostPort(c.Host, strconv.Itoa(port))
}

// HostKeyPin is how a host key is verified: by Fingerprint, or by the known_hosts file.
type HostKeyPin struct {
	Fingerprint string // "SHA256:...", without the key type that may follow it in the configuration
	// Algorithms are the host key algorithms to ask the server for: the configured ones, or
	// those of the pinned key's type. Nil means Go's default order (ECDSA, then RSA, then
	// Ed25519), for a fingerprint that names no type.
	Algorithms []string
	known      ssh.HostKeyCallback
}

// HostKeyPin reads the pinned key: the fingerprint and its type, or the known_hosts file and
// the types of its keys for the host. The transfers and the certificate check both use it, so
// they ask the server for the same key.
func (c SFTPConfig) HostKeyPin() (HostKeyPin, error) {
	fingerprint, algorithms, err := parseFingerprint(c.HostKeyFingerprint)
	if err != nil {
		return HostKeyPin{}, fmt.Errorf("sftp %s: %w", c.Host, err)
	}
	pin := HostKeyPin{Fingerprint: fingerprint, Algorithms: algorithms}
	if c.KnownHostsFile != "" {
		if pin.known, err = knownhosts.New(c.KnownHostsFile); err != nil {
			return HostKeyPin{}, fmt.Errorf("sftp %s: known hosts: %w", c.Host, err)
		}
		pin.Algorithms = knownAlgorithms(pin.known, c.addr())
	}
	if len(c.HostKeyAlgorithms) > 0 {
		pin.Algorithms = c.HostKeyAlgorithms
	}
	return pin, nil
}

// keyTypeAlgorithms maps a key type, as ssh-keygen -l prints it, to the host key algorithms
// that present a key of that type, in Go's order of preference. RSA's leave out ssh-rsa, signed
// with SHA-1: a server that has only that one needs hostKeyAlgorithms.
var keyTypeAlgorithms = map[string][]string{
	"ED25519": {ssh.KeyAlgoED25519},
	"ECDSA":   {ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521},
	"RSA":     {ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256},
}

// keyType is the type of a key as ssh-keygen -l prints it: ED25519, ECDSA, RSA.
func keyType(key ssh.PublicKey) string {
	switch t := key.Type(); {
	case t == ssh.KeyAlgoED25519:
		return "ED25519"
	case strings.HasPrefix(t, "ecdsa-sha2-"):
		return "ECDSA"
	case t == ssh.KeyAlgoRSA:
		return "RSA"
	default:
		return t
	}
}

// parseFingerprint reads a pinned fingerprint: "SHA256:...", optionally followed by its key
// type, as ssh-keygen -l prints it ("SHA256:... (ED25519)", or the whole line
// "256 SHA256:... comment (ED25519)"). It returns the fingerprint and the host key
// algorithms of its type, nil when it names none.
func parseFingerprint(s string) (string, []string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil, nil
	}
	var algorithms []string
	if open := strings.LastIndex(s, "("); open >= 0 && strings.HasSuffix(s, ")") {
		typ := strings.ToUpper(strings.TrimSpace(s[open+1 : len(s)-1]))
		if algorithms = keyTypeAlgorithms[typ]; algorithms == nil {
			return "", nil, fmt.Errorf("hostKeyFingerprint: unknown key type %q: use ED25519, ECDSA or RSA, or set hostKeyAlgorithms", typ)
		}
		s = strings.TrimSpace(s[:open])
	}
	for _, field := range strings.Fields(s) {
		if strings.HasPrefix(field, "SHA256:") && len(field) > len("SHA256:") {
			return field, algorithms, nil
		}
	}
	return "", nil, errors.New(`hostKeyFingerprint: write the key's SHA-256 fingerprint as ssh-keygen -l prints it, "SHA256:... (ED25519)"`)
}

// knownAlgorithms returns the host key algorithms of the key types known_hosts has for addr,
// Ed25519 first, or nil when it has none (a host it knows only through a certificate
// authority, or not at all). Go would otherwise ask for ECDSA first, and a server that has
// both keys would present its ECDSA key where known_hosts has its Ed25519 one (golang/go#29286).
func knownAlgorithms(known ssh.HostKeyCallback, addr string) []string {
	var keyErr *knownhosts.KeyError
	if !errors.As(known(addr, &net.TCPAddr{IP: net.IPv4zero}, probeKey()), &keyErr) {
		return nil
	}
	types := map[string]bool{}
	for _, k := range keyErr.Want {
		types[keyType(k.Key)] = true
	}
	var algorithms []string
	for _, typ := range []string{"ED25519", "ECDSA", "RSA"} {
		if types[typ] {
			algorithms = append(algorithms, keyTypeAlgorithms[typ]...)
		}
	}
	return algorithms
}

// probeKey is a key no known_hosts file has: checked against it, it lists the host's keys.
var probeKey = sync.OnceValue(func() ssh.PublicKey {
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	key, err := ssh.NewPublicKey(pub)
	if err != nil {
		panic(err)
	}
	return key
})

// Dialer validates the configuration, reads its secrets once and returns a Dialer.
func (c SFTPConfig) Dialer(getenv func(string) string) (Dialer, error) {
	sshConfig, addr, err := c.ClientConfig(getenv)
	if err != nil {
		return nil, err
	}
	timeout := sshConfig.Timeout
	return func(ctx context.Context) (Session, error) {
		conn, err := dialIdle(ctx, addr, timeout)
		if err != nil {
			return nil, err
		}
		// ssh.ClientConfig.Timeout only covers the TCP connection: bound the handshakes of SSH and
		// of SFTP too, by the timeout and by ctx, until the session is the caller's to close.
		conn.until.Store(time.Now().Add(timeout).UnixNano())
		stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
		defer stop()
		sshConn, chans, reqs, err := ssh.NewClientConn(conn, addr, sshConfig)
		if err != nil {
			_ = conn.Close()
			return nil, noPinnedType(addr, err)
		}
		client := ssh.NewClient(sshConn, chans, reqs)
		sc, err := sftp.NewClient(client)
		if err != nil {
			_ = conn.Close()
			_ = client.Close()
			return nil, err
		}
		conn.until.Store(0)
		s := &sftpSession{c: sc, ssh: client, conn: conn, done: make(chan struct{})}
		go s.keepAlive(timeout / 3)
		return s, nil
	}, nil
}

func pinnedHostKey(fingerprint string) ssh.HostKeyCallback {
	return func(hostname string, _ net.Addr, key ssh.PublicKey) error {
		got := ssh.FingerprintSHA256(key)
		if subtle.ConstantTimeCompare([]byte(got), []byte(fingerprint)) != 1 {
			return fmt.Errorf("%w for %s: got %s (%s)", ErrHostKey, hostname, got, keyType(key))
		}
		return nil
	}
}

// noPinnedType reports a server that has no key of the pinned type as ErrHostKey: its keys
// changed, or the pin is wrong, and trying again will not help.
func noPinnedType(addr string, err error) error {
	if err != nil && strings.Contains(err.Error(), "no common algorithm for host key") {
		return fmt.Errorf("%w for %s: the server has no key of the pinned type: %w", ErrHostKey, addr, err)
	}
	return err
}

// knownHostKey checks the key against known_hosts, and reports a key it does not have, or a
// revoked one, as ErrHostKey, like a fingerprint that does not match: refused for good.
func knownHostKey(known ssh.HostKeyCallback) ssh.HostKeyCallback {
	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		err := known(hostname, remote, key)
		var keyErr *knownhosts.KeyError
		var revoked *knownhosts.RevokedError
		if errors.As(err, &keyErr) || errors.As(err, &revoked) {
			return fmt.Errorf("%w for %s: got %s (%s): %w", ErrHostKey, hostname, ssh.FingerprintSHA256(key), keyType(key), err)
		}
		return err
	}
}

type sftpSession struct {
	c    *sftp.Client
	ssh  *ssh.Client
	conn *idleConn
	done chan struct{}
	once sync.Once
}

// keepAlive sends an SSH keepalive every interval. The answers keep an idle but healthy
// connection under the read timeout; a dead peer makes the read time out and the
// session fail instead of hanging.
func (s *sftpSession) keepAlive(interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-ticker.C:
			if _, _, err := s.ssh.SendRequest("keepalive@openssh.com", true, nil); err != nil {
				_ = s.Close()
				return
			}
		}
	}
}

// How long the SFTP server may take to answer one request, and to give a listing or 1 MiB of a file. Its
// sshd answers the keepalives while its sftp process hangs, so that the connection is never idle: the
// session would otherwise hold a poll or a delivery until their own limit, ten minutes.
var (
	requestLimit  = 2 * time.Minute
	transferLimit = 5 * time.Minute
)

// within closes the connection unless what it returns is called before limit.
func (s *sftpSession) within(limit time.Duration) (answered func() bool) {
	return time.AfterFunc(limit, func() { _ = s.conn.Close() }).Stop
}

// patientReader reads a file whose server answers within transferLimit.
type patientReader struct {
	f *sftp.File
	s *sftpSession
}

func (r patientReader) Read(b []byte) (int, error) {
	defer r.s.within(transferLimit)()
	return r.f.Read(b)
}

// patientWriter writes a file whose server answers each request within requestLimit.
type patientWriter struct {
	f *sftp.File
	s *sftpSession
}

func (w patientWriter) Write(b []byte) (int, error) {
	defer w.s.within(requestLimit)()
	return w.f.Write(b)
}

func (w patientWriter) Close() error {
	defer w.s.within(requestLimit)()
	return w.f.Close()
}

func (s *sftpSession) List(dir string) ([]Entry, error) {
	defer s.within(transferLimit)()
	// ReadDir holds every entry the server sends. Once there are enough, it asks for no more, and
	// gives those it has.
	enough, cut := context.WithCancel(context.Background())
	defer cut()
	s.conn.AllowUntil(replies.Listing, replies.ListingHard, cut)
	infos, err := s.c.ReadDirContext(enough, dir)
	s.conn.Allow(replies.Unlimited)
	if s.conn.Exceeded() {
		return nil, errListing
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		return nil, err
	}
	if len(infos) > replies.Entries {
		infos, err = infos[:replies.Entries], context.Canceled
	}
	entries := make([]Entry, 0, len(infos))
	for _, fi := range infos {
		entries = append(entries, entryOf(fi))
	}
	if err != nil {
		return entries, errListing
	}
	return entries, nil
}

// errListing is the error of a listing that was cut (Session.List).
var errListing = fmt.Errorf("listing: %w (%d MiB or %d entries)", replies.ErrTooLong, replies.Listing>>20, replies.Entries)

func entryOf(fi os.FileInfo) Entry {
	return Entry{Name: fi.Name(), Size: fi.Size(), ModTime: fi.ModTime(), Dir: !fi.Mode().IsRegular()}
}

func (s *sftpSession) Stat(p string) (Entry, error) {
	defer s.within(requestLimit)()
	fi, err := s.c.Stat(p)
	if err != nil {
		return Entry{}, err // pkg/sftp maps "no such file" to os.ErrNotExist
	}
	return entryOf(fi), nil
}

// readAhead is how much of a file is asked for at once, in requests of 32 KiB sent together: one
// at a time, a server 200 ms away would give 160 KB a second whatever its bandwidth, and a file of
// 100 MiB would never end within a poll (#725).
const readAhead = 1 << 20

func (s *sftpSession) Open(p string) (io.ReadCloser, error) {
	defer s.within(requestLimit)()
	f, err := s.c.Open(p)
	if err != nil {
		return nil, err
	}
	return struct {
		io.Reader
		io.Closer
	}{bufio.NewReaderSize(patientReader{f, s}, readAhead), f}, nil
}

// Create opens a new file exclusively: it fails if the name exists.
func (s *sftpSession) Create(p string) (io.WriteCloser, error) {
	defer s.within(requestLimit)()
	f, err := s.c.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return nil, err
	}
	return patientWriter{f, s}, nil
}

// Rename is the plain SFTP rename, which fails when the target exists: a file never
// silently replaces another one.
func (s *sftpSession) Rename(from, to string) error {
	defer s.within(requestLimit)()
	return s.c.Rename(from, to)
}

func (s *sftpSession) Remove(p string) error {
	defer s.within(requestLimit)()
	return s.c.Remove(p)
}

func (s *sftpSession) Close() error {
	var err error
	s.once.Do(func() {
		close(s.done)
		// The connection first: the two others wait for the server to end its side, which it may
		// never do. They then only release what they hold.
		err = s.conn.Close()
		_, _ = s.c.Close(), s.ssh.Close()
	})
	return err
}
