package remote

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// badFTP is an FTP server of one file, whose transfers go wrong in ways a real server cannot be
// asked to (#610): what it lists and what it confirms need not be what it sends.
type badFTP struct {
	content string // the file, as it lists it
	// transfer writes what goes through the data connection of a RETR, closes it or not, and
	// returns the reply on the control connection, "" for none at all.
	transfer func(data net.Conn) string

	mu       sync.Mutex
	commands []string
}

func (b *badFTP) received(command string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.ContainsFunc(b.commands, func(c string) bool { return strings.HasPrefix(c, command) })
}

const ftpFacts = "type=file;size=%d;modify=20270101120000; orders.edi"

func (b *badFTP) serve(t *testing.T, conn net.Conn) {
	defer func() { _ = conn.Close() }()
	reply := func(format string, a ...any) { _, _ = fmt.Fprintf(conn, format+"\r\n", a...) }
	var data net.Listener
	reply("220 ready")
	for lines := bufio.NewScanner(conn); lines.Scan(); {
		command := lines.Text()
		b.mu.Lock()
		b.commands = append(b.commands, command)
		b.mu.Unlock()
		switch verb, _, _ := strings.Cut(command, " "); verb {
		case "USER":
			reply("331 password")
		case "PASS":
			reply("230 in")
		case "FEAT":
			reply("211-Features\r\n MLST type*;size*;modify*;\r\n211 End")
		case "EPSV":
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Error(err)
				return
			}
			defer func() { _ = ln.Close() }()
			data = ln
			reply("229 Entering Extended Passive Mode (|||%d|)", ln.Addr().(*net.TCPAddr).Port)
		case "MLST":
			reply("250-Listing\r\n "+ftpFacts+"\r\n250 End", len(b.content))
		case "MLSD", "RETR":
			c, err := data.Accept()
			if err != nil {
				return
			}
			defer func() { _ = c.Close() }()
			reply("150 opening")
			if verb == "MLSD" {
				_, _ = fmt.Fprintf(c, ftpFacts+"\r\n", len(b.content))
				_ = c.Close()
				reply("226 done")
			} else if answer := b.transfer(c); answer != "" {
				reply("%s", answer)
			}
		case "DELE":
			reply("250 gone")
		default:
			reply("200 ok")
		}
	}
}

func startBadFTP(t *testing.T, b *badFTP) Dialer {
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
			go b.serve(t, conn)
		}
	}()
	return dialer(t, FTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi", TLS: FTPPlaintext,
		Password: secret.Ref{Env: "TEST_PASSWORD"}, Timeout: connconfig.Duration(300 * time.Millisecond)})
}

// A transfer that did not go well is never delivered, stored or removed from the server,
// whatever the server says of it, and a server that goes silent does not hold the poll.
func TestFTPPollTakesOnlyATransferThatWentWell(t *testing.T) {
	content := strings.Repeat("LIN+1++4000862141404:SRS'", 400)
	half := content[:len(content)/2]
	send := func(data net.Conn, s string) { _, _ = io.WriteString(data, s); _ = data.Close() }
	for name, tc := range map[string]struct {
		transfer func(data net.Conn) string
		taken    bool
	}{
		"whole and confirmed":              {func(c net.Conn) string { send(c, content); return "226 done" }, true},
		"half, confirmed all the same":     {func(c net.Conn) string { send(c, half); return "226 done" }, false},
		"half, then aborted":               {func(c net.Conn) string { send(c, half); return "426 aborted" }, false},
		"whole, then aborted":              {func(c net.Conn) string { send(c, content); return "451 read error" }, false},
		"longer than listed":               {func(c net.Conn) string { send(c, content+half); return "226 done" }, false},
		"nothing, confirmed":               {func(c net.Conn) string { _ = c.Close(); return "226 done" }, false},
		"half, then silence":               {func(c net.Conn) string { _, _ = io.WriteString(c, half); return "" }, false},
		"whole, then never confirmed":      {func(c net.Conn) string { send(c, content); return "" }, false},
		"whole, the connection never ends": {func(c net.Conn) string { _, _ = io.WriteString(c, content); return "" }, false},
	} {
		t.Run(name, func(t *testing.T) {
			b := &badFTP{content: content, transfer: tc.transfer}
			a := &archive.Memory{}
			var delivered []Received
			p := &Poller{Endpoint: "partner", Dial: startBadFTP(t, b), Dir: "/out", TakeUnstable: true, Archive: a,
				Leases: &lease.Memory{}, Owner: "r1",
				Deliver: func(_ context.Context, r Received) error { delivered = append(delivered, r); return nil }}
			started := time.Now()
			_, err := p.PollOnce(t.Context())
			if took := time.Since(started); took > 30*time.Second {
				t.Errorf("the poll took %v", took)
			}
			if tc.taken {
				if err != nil || len(delivered) != 1 || delivered[0].Size != int64(len(content)) || !b.received("DELE") {
					t.Fatalf("%v, delivered %v, removed %v; want the file taken", err, delivered, b.received("DELE"))
				}
				return
			}
			if err == nil || len(delivered) != 0 || b.received("DELE") {
				t.Fatalf("%v, delivered %v, removed %v; want an error, and the file left", err, delivered, b.received("DELE"))
			}
		})
	}
}
