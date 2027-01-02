package remote

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/lease/leasetest"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

/*
 * #109 against real servers: replicas of the connectors, each with its own PostgreSQL lease
 * (an advisory lock on a connection of its own, as separate processes have), poll one SFTP
 * directory and one FTP directory of an SFTPGo server, and no file is downloaded twice. They
 * run when the CI's Go job (or a run as docs/development.md says) gives:
 *
 *   LIBREDI_TEST_DATABASE_URL  PostgreSQL, for the leases
 *   LIBREDI_TEST_SFTP_ADDR     host:port of SFTPGo's SFTP server
 *   LIBREDI_TEST_FTP_ADDR      host:port of SFTPGo's FTP server (plain FTP, passive mode)
 *   LIBREDI_TEST_SERVER_USER, LIBREDI_TEST_SERVER_PASSWORD   a user of both, fictitious
 */

type serverEnv struct {
	db             *pgx.ConnConfig
	sftp, ftp      string
	user, password string
}

func testServers(t *testing.T) serverEnv {
	t.Helper()
	env := serverEnv{sftp: os.Getenv("LIBREDI_TEST_SFTP_ADDR"), ftp: os.Getenv("LIBREDI_TEST_FTP_ADDR"),
		user: os.Getenv("LIBREDI_TEST_SERVER_USER"), password: os.Getenv("LIBREDI_TEST_SERVER_PASSWORD")}
	url := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if url == "" || env.sftp == "" || env.ftp == "" || env.user == "" || env.password == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL, LIBREDI_TEST_SFTP_ADDR, LIBREDI_TEST_FTP_ADDR and the server user are not all set")
	}
	cfg, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	env.db = cfg
	return env
}

func (e serverEnv) getenv(name string) string {
	if name == "SERVER_PASSWORD" {
		return e.password
	}
	return ""
}

func hostPort(t *testing.T, addr string) (string, int) {
	t.Helper()
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatal(err)
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	return host, n
}

// sftpHostKey reads the host key the server presents, to pin it as a real configuration does.
func sftpHostKey(t *testing.T, addr string) string {
	t.Helper()
	var fingerprint string
	cfg := &ssh.ClientConfig{User: "probe", Timeout: 5 * time.Second,
		Auth: []ssh.AuthMethod{ssh.Password("probe")},
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			fingerprint = ssh.FingerprintSHA256(key)
			return errors.New("host key read")
		}}
	if c, err := ssh.Dial("tcp", addr, cfg); err == nil {
		_ = c.Close()
	}
	if fingerprint == "" {
		t.Fatalf("no host key from %s", addr)
	}
	return fingerprint
}

func TestReplicasPollRealServersWithoutDownloadingAFileTwice(t *testing.T) {
	env := testServers(t)
	sftpHost, sftpPort := hostPort(t, env.sftp)
	ftpHost, ftpPort := hostPort(t, env.ftp)
	sftpDial, err := SFTPConfig{Host: sftpHost, Port: sftpPort, User: env.user,
		Password: secret.Ref{Env: "SERVER_PASSWORD"}, HostKeyFingerprint: sftpHostKey(t, env.sftp)}.Dialer(env.getenv)
	if err != nil {
		t.Fatal(err)
	}
	ftpDial, err := FTPConfig{Host: ftpHost, Port: ftpPort, User: env.user, Password: secret.Ref{Env: "SERVER_PASSWORD"},
		TLS: FTPPlaintext}.Dialer(env.getenv)
	if err != nil {
		t.Fatal(err)
	}
	for name, dial := range map[string]Dialer{"sftp": sftpDial, "ftp": ftpDial} {
		t.Run(name, func(t *testing.T) { replicasPoll(t, env, name, dial) })
	}
}

// replicasPoll writes files of a prefix of this run into the user's folder, then lets three
// replicas poll them at once until none is left.
func replicasPoll(t *testing.T, env serverEnv, kind string, dial Dialer) {
	const files, replicas, dir = 30, 3, "/"
	prefix := fmt.Sprintf("replicas-%s-%d", kind, time.Now().UnixNano())
	s, closeSession, err := open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removePrefixed(t, dial, dir, prefix) }) // before: a failed upload leaves files
	for i := range files {
		w, err := s.Create(fmt.Sprintf("/%s-order-%02d.edi", prefix, i))
		if err != nil {
			closeSession()
			t.Fatal(err)
		}
		_, _ = fmt.Fprintf(w, "UNB+UNOA:3+PARTNER+LIBREDI+261211:2300+IC%06d'", i)
		if err := w.Close(); err != nil {
			closeSession()
			t.Fatal(err)
		}
	}
	closeSession()

	endpoint := "replicas-" + kind + strconv.FormatInt(time.Now().UnixNano(), 36)
	var mu sync.Mutex
	delivered := map[string]int{}
	var held atomic.Int32
	// The replica that takes the lease first delivers only once another has found the lease
	// held: the replicas do poll at the same time, whatever the speed of the machine. Or after
	// two seconds: a lease that does not keep the others out then shows as files delivered
	// twice, not as a poll that waits for the timeout.
	contended := make(chan struct{})
	var contendedOnce sync.Once
	gate := time.AfterFunc(2*time.Second, func() { contendedOnce.Do(func() { close(contended) }) })
	defer gate.Stop()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	a := &archive.Memory{}
	schema := leasetest.Schema(t, env.db)
	var wg sync.WaitGroup
	for r := range replicas {
		leases := &lease.Postgres{Config: env.db, Schema: schema} // a connection of its own, as another process has
		defer leases.Close()
		p := &Poller{Endpoint: endpoint, Dial: dial, Dir: dir, Pattern: prefix + "-*", Archive: a, Leases: leases,
			Owner: fmt.Sprintf("replica-%d", r), LeaseTTL: 10 * time.Second,
			Deliver: func(ctx context.Context, rec Received) error {
				select {
				case <-contended:
				case <-ctx.Done():
					return ctx.Err()
				}
				mu.Lock()
				defer mu.Unlock()
				delivered[rec.RemotePath]++
				return nil
			}}
		wg.Go(func() {
			for ctx.Err() == nil {
				_, err := p.PollOnce(ctx)
				switch {
				case errors.Is(err, lease.ErrHeld):
					held.Add(1)
					contendedOnce.Do(func() { close(contended) })
				case err != nil && ctx.Err() == nil:
					t.Errorf("replica %d: %v", r, err)
					cancel() // the others stop too, instead of running to the timeout
				}
				mu.Lock()
				done := len(delivered) == files
				mu.Unlock()
				if done {
					return
				}
				time.Sleep(50 * time.Millisecond)
			}
		})
	}
	wg.Wait()
	mu.Lock()
	n := len(delivered)
	mu.Unlock()
	if t.Failed() {
		return
	}
	if n != files {
		t.Fatalf("%d of %d files delivered before the timeout", n, files)
	}
	for name, times := range delivered {
		if times != 1 {
			t.Errorf("%s downloaded and delivered %d times", name, times)
		}
	}
	if held.Load() == 0 {
		t.Error("no replica ever found the lease held: they did not poll at the same time")
	}
	s, closeSession, err = open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSession()
	left, err := s.List(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range left {
		if strings.HasPrefix(e.Name, prefix) {
			t.Errorf("%s is still on the server", e.Name)
		}
	}
}

// A replica that dies while it holds the lease (its session to PostgreSQL ends, as when the
// process is killed) frees it at once: another replica polls the files it left.
func TestAReplicaThatDiesFreesItsLease(t *testing.T) {
	env := testServers(t)
	sftpHost, sftpPort := hostPort(t, env.sftp)
	dial, err := SFTPConfig{Host: sftpHost, Port: sftpPort, User: env.user,
		Password: secret.Ref{Env: "SERVER_PASSWORD"}, HostKeyFingerprint: sftpHostKey(t, env.sftp)}.Dialer(env.getenv)
	if err != nil {
		t.Fatal(err)
	}
	name := fmt.Sprintf("dies-%d.edi", time.Now().UnixNano())
	s, closeSession, err := open(t.Context(), dial)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removePrefixed(t, dial, "/", name) })
	w, err := s.Create("/" + name)
	if err == nil {
		_, _ = w.Write([]byte("UNB+UNOA:3'"))
		err = w.Close()
	}
	closeSession()
	if err != nil {
		t.Fatal(err)
	}

	schema := leasetest.Schema(t, env.db)
	endpoint := "dies-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	stuck := make(chan struct{})
	var stuckOnce sync.Once
	// A lease of a few seconds: renewed every second, so that a slow runner does not lose it
	// before the kill, and the kill is seen within a second or two.
	dying := &Poller{Endpoint: endpoint, Dial: dial, Dir: "/", Pattern: name, Archive: &archive.Memory{}, TakeUnstable: true,
		Leases: &lease.Postgres{Config: env.db, Schema: schema}, Owner: "dying", LeaseTTL: 3 * time.Second,
		Deliver: func(ctx context.Context, _ Received) error {
			stuckOnce.Do(func() { close(stuck) })
			<-ctx.Done() // hangs until its lease is found lost
			return ctx.Err()
		}}
	dyingDone := make(chan error, 1)
	go func() { _, err := dying.PollOnce(t.Context()); dyingDone <- err }()
	select {
	case <-stuck:
	case err := <-dyingDone:
		t.Fatalf("the dying replica's poll ended before its delivery: %v", err)
	case <-time.After(30 * time.Second):
		t.Fatal("the dying replica never started its delivery")
	}
	// The process dies: its sessions end. Here, PostgreSQL ends the dying replica's session,
	// the one that holds the endpoint's lease, and no other.
	killLeaseSession(t, env.db, "remote:"+endpoint)
	select {
	case <-dyingDone:
	case <-time.After(15 * time.Second):
		t.Fatal("the dying replica kept running after its lease was lost")
	}

	var got []Received
	other := &Poller{Endpoint: endpoint, Dial: dial, Dir: "/", Pattern: name, Archive: &archive.Memory{}, TakeUnstable: true,
		Leases: &lease.Postgres{Config: env.db, Schema: schema}, Owner: "other",
		Deliver: func(_ context.Context, r Received) error { got = append(got, r); return nil }}
	if _, err := other.PollOnce(t.Context()); err != nil {
		t.Fatalf("the other replica: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("the other replica delivered %d files, want the one the dying replica left", len(got))
	}
}

// killLeaseSession ends the session that holds the lease key: the replica owning it is gone.
// The lock is found as the lease package takes it (lease/postgres.go: the first 8 bytes of a
// SHA-256, as a bigint advisory lock), in this database only, so that the other tests sharing
// the database, and the other databases of the server, keep theirs. Ending a session needs a
// superuser or pg_signal_backend: a test database, never a production one.
func killLeaseSession(t *testing.T, cfg *pgx.ConnConfig, key string) {
	t.Helper()
	sum := sha256.Sum256([]byte("libredi.connectors.lease:" + key))
	lock := int64(binary.BigEndian.Uint64(sum[:8]))
	conn, err := pgx.ConnectConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	var n int
	err = conn.QueryRow(t.Context(), `SELECT count(pg_terminate_backend(pid)) FROM pg_locks
		WHERE locktype = 'advisory' AND granted AND classid = $1::bigint::oid AND objid = $2::bigint::oid
			AND objsubid = 1 AND pid <> pg_backend_pid()
			AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
		int64(uint64(lock)>>32), int64(uint32(lock))).Scan(&n)
	if err != nil || n != 1 {
		t.Fatalf("ended %d sessions holding the lease, want 1: %v", n, err)
	}
}

// removePrefixed removes what a failed test left on the server: the files of its prefix. It
// says what it could not do, and gives up after 10 seconds.
func removePrefixed(t *testing.T, dial Dialer, dir, prefix string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	s, closeSession, err := open(ctx, dial)
	if err != nil {
		t.Logf("could not remove the files %s* left on the server: %v", prefix, err)
		return
	}
	defer closeSession()
	entries, err := s.List(dir)
	if err != nil {
		t.Logf("could not list the files %s* left on the server: %v", prefix, err)
		return
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name, prefix) {
			if err := s.Remove(path.Join(dir, e.Name)); err != nil {
				t.Logf("could not remove %s: %v", e.Name, err)
			}
		}
	}
}
