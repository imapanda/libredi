package remote

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// endlessSFTP is an SFTP server whose listings never end.
func endlessSFTP(t *testing.T) SFTPConfig {
	t.Helper()
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(key)
	config := &ssh.ServerConfig{PasswordCallback: func(ssh.ConnMetadata, []byte) (*ssh.Permissions, error) { return nil, nil }}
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
			go func() {
				_, chans, reqs, err := ssh.NewServerConn(conn, config)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					ch, rs, _ := nc.Accept()
					go func() {
						for r := range rs {
							_ = r.Reply(true, nil)
						}
					}()
					go serveEndless(ch)
				}
			}()
		}
	}()
	return SFTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi", Password: secret.Ref{Env: "TEST_PASSWORD"},
		HostKeyFingerprint: ssh.FingerprintSHA256(signer.PublicKey()), Timeout: connconfig.Duration(5 * time.Second)}
}

// serveEndless answers the packets of an SFTP client by hand: each READDIR with 10 000 more names.
func serveEndless(ch io.ReadWriter) {
	send := func(typ byte, body []byte) {
		b := binary.BigEndian.AppendUint32(nil, uint32(len(body)+1))
		_, _ = ch.Write(append(append(b, typ), body...))
	}
	var names []byte
	const n = 10000
	for i := 0; i < n; i++ {
		names = append(names, 0, 0, 0, 1, 'a', 0, 0, 0, 0, 0, 0, 0, 0)
	}
	for {
		var l [4]byte
		if _, err := io.ReadFull(ch, l[:]); err != nil {
			return
		}
		p := make([]byte, binary.BigEndian.Uint32(l[:]))
		if _, err := io.ReadFull(ch, p); err != nil {
			return
		}
		switch p[0] {
		case 1:
			send(2, []byte{0, 0, 0, 3})
		case 11: // opendir
			send(102, append(append([]byte{}, p[1:5]...), 0, 0, 0, 1, 'h'))
		case 12: // readdir
			b := append(append([]byte{}, p[1:5]...), 0, 0, 0, 0)
			binary.BigEndian.PutUint32(b[4:], n)
			send(104, append(b, names...))
		default:
			send(101, append(append([]byte{}, p[1:5]...), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))
		}
	}
}

// endlessFTP is an FTP server whose greeting, or else whose listings, never end.
func endlessFTP(t *testing.T, greeting bool) FTPConfig {
	t.Helper()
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
			go func() {
				defer func() { _ = conn.Close() }()
				if greeting {
					chunk := strings.Repeat("220-hello\r\n", 1000)
					for {
						if _, err := io.WriteString(conn, chunk); err != nil {
							return
						}
					}
				}
				_, _ = fmt.Fprint(conn, "220 hi\r\n")
				var data net.Listener
				r := bufio.NewScanner(conn)
				for r.Scan() {
					switch cmd, _, _ := strings.Cut(r.Text(), " "); cmd {
					case "USER":
						_, _ = fmt.Fprint(conn, "331 pw\r\n")
					case "PASS":
						_, _ = fmt.Fprint(conn, "230 in\r\n")
					case "FEAT":
						_, _ = fmt.Fprint(conn, "211-F\r\n MLST type*;size*;modify*;\r\n211 E\r\n")
					case "EPSV":
						data, _ = net.Listen("tcp", "127.0.0.1:0")
						_, _ = fmt.Fprintf(conn, "229 ok (|||%d|)\r\n", data.Addr().(*net.TCPAddr).Port)
					case "MLSD", "LIST":
						c, _ := data.Accept()
						_, _ = fmt.Fprint(conn, "150 go\r\n")
						chunk := strings.Repeat("type=file; a\r\n", 1000)
						for err := error(nil); err == nil; {
							_, err = io.WriteString(c, chunk)
						}
						_, _ = fmt.Fprint(conn, "426 cut\r\n")
					default:
						_, _ = fmt.Fprint(conn, "200 ok\r\n")
					}
				}
			}()
		}
	}()
	return FTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi", Password: secret.Ref{Env: "TEST_PASSWORD"},
		TLS: FTPPlaintext, Timeout: connconfig.Duration(5 * time.Second)}
}

// A server decides neither how much of its answers a session holds nor when a session ends: a
// listing and a greeting are read up to a limit. The first entries of the listing are given, and the
// session goes on.
func TestAnAnswerWithoutAnEndIsCut(t *testing.T) {
	tests := map[string]interface {
		Dialer(getenv func(string) string) (Dialer, error)
	}{
		"SFTP listing": endlessSFTP(t),
		"FTP listing":  endlessFTP(t, false),
		"FTP greeting": endlessFTP(t, true),
	}
	for name, cfg := range tests {
		t.Run(name, func(t *testing.T) {
			dial, err := cfg.Dialer(testEnv)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			s, closeSession, err := open(ctx, dial)
			var entries []Entry
			if err == nil {
				defer closeSession()
				entries, err = s.List("/")
			}
			runtime.ReadMemStats(&after)
			if !errors.Is(err, replies.ErrTooLong) {
				t.Fatalf("got %v, want %v", err, replies.ErrTooLong)
			}
			if ctx.Err() != nil {
				t.Fatal("the session ended only with its context")
			}
			// The shortest entries there are, which cost many times what the server sent: still a part
			// of the 256 MiB of the container, with what the garbage collector lets go.
			if used := after.TotalAlloc - before.TotalAlloc; used > 150<<20 {
				t.Fatalf("%d MiB allocated for an answer of %d MiB at most", used>>20, replies.Listing>>20)
			} else {
				t.Logf("%d MiB allocated", used>>20)
			}
			if s == nil {
				return
			}
			if len(entries) != replies.Entries || entries[0].Name != "a" {
				t.Errorf("%d entries given, want the first %d", len(entries), replies.Entries)
			}
			if again, err := s.List("/"); len(again) != len(entries) || !errors.Is(err, replies.ErrTooLong) {
				t.Errorf("the session does not go on: %d entries, %v", len(again), err)
			}
		})
	}
}

// The greeting of a server that trickles its bytes never leaves the connection idle: it ends with
// the poll, which has no session to close yet.
func TestASlowGreetingEndsWithThePoll(t *testing.T) {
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
			go func() {
				defer func() { _ = conn.Close() }()
				for err := error(nil); err == nil; time.Sleep(20 * time.Millisecond) {
					_, err = io.WriteString(conn, "220-wait\r\n")
				}
			}()
		}
	}()
	dial, err := FTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi",
		Password: secret.Ref{Env: "TEST_PASSWORD"}, TLS: FTPPlaintext, Timeout: connconfig.Duration(5 * time.Second)}.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	ended := make(chan error, 1)
	go func() {
		_, err := dial(ctx)
		ended <- err
	}()
	select {
	case err := <-ended:
		if err == nil {
			t.Fatal("a greeting without an end opened a session")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the connection outlived the poll")
	}
}
