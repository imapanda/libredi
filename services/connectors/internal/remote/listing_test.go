package remote

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// longList is a folder of n files, listed a page at a time; n is how many, or endless below zero.
type longList struct {
	n      int64
	name   string // of each file, after its number
	listed atomic.Int64
}

func (l *longList) ListAt(out []os.FileInfo, offset int64) (int, error) {
	for i := range out {
		at := offset + int64(i)
		if l.n >= 0 && at >= l.n {
			return i, io.EOF
		}
		out[i] = listedFile{fmt.Sprintf("%09d%s", at, l.name)}
		l.listed.Add(1)
	}
	return len(out), nil
}

func (l *longList) Filelist(*sftp.Request) (sftp.ListerAt, error) { return l, nil }
func (l *longList) Fileread(*sftp.Request) (io.ReaderAt, error)   { return strings.NewReader(""), nil }
func (l *longList) Filewrite(*sftp.Request) (io.WriterAt, error)  { return nil, sftp.ErrSSHFxFailure }
func (l *longList) Filecmd(*sftp.Request) error                   { return sftp.ErrSSHFxFailure }

type listedFile struct{ name string }

func (f listedFile) Name() string       { return f.name }
func (f listedFile) Size() int64        { return 12 }
func (f listedFile) Mode() os.FileMode  { return 0o644 }
func (f listedFile) ModTime() time.Time { return time.Unix(1_800_000_000, 0) }
func (f listedFile) IsDir() bool        { return false }
func (f listedFile) Sys() any           { return nil }

// endlessFTP answers LIST (and MLSD, when mlsd) with lines without end, or lines times line; a
// line without an end when line has no line break.
func endlessFTP(t *testing.T, mlsd bool, lines int, line string) (FTPConfig, *atomic.Int64) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	sent := &atomic.Int64{}
	serve := func(c net.Conn) {
		defer func() { _ = c.Close() }()
		data, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return
		}
		defer func() { _ = data.Close() }()
		port := data.Addr().(*net.TCPAddr).Port
		_, _ = fmt.Fprint(c, "220 ready\r\n")
		in := bufio.NewScanner(c)
		for in.Scan() {
			verb, _, _ := strings.Cut(in.Text(), " ")
			switch strings.ToUpper(verb) {
			case "USER":
				_, _ = fmt.Fprint(c, "331 password\r\n")
			case "PASS":
				_, _ = fmt.Fprint(c, "230 in\r\n")
			case "FEAT":
				feat := "211-features\r\n"
				if mlsd {
					feat += " MLST type*;size*;modify*;\r\n"
				}
				_, _ = fmt.Fprint(c, feat+"211 end\r\n")
			case "TYPE", "OPTS":
				_, _ = fmt.Fprint(c, "200 ok\r\n")
			case "EPSV":
				_, _ = fmt.Fprintf(c, "229 passive (|||%d|)\r\n", port)
			case "LIST", "MLSD":
				_, _ = fmt.Fprint(c, "150 listing\r\n")
				d, err := data.Accept()
				if err != nil {
					return
				}
				for i := 0; lines < 0 || i < lines; i++ {
					n, err := fmt.Fprint(d, line)
					sent.Add(int64(n))
					if err != nil {
						break
					}
				}
				_ = d.Close()
				_, _ = fmt.Fprint(c, "226 done\r\n")
			default:
				_, _ = fmt.Fprint(c, "502 no\r\n")
			}
		}
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go serve(c)
		}
	}()
	return FTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi", TLS: FTPPlaintext,
		Password: secret.Ref{Env: "TEST_PASSWORD"}, Timeout: connconfig.Duration(5 * time.Second)}, sent
}

// listing polls a server whose listing goes on, and checks that the poll ends by itself with the
// error of a listing too large, having held little of it.
func listing(t *testing.T, dial Dialer) {
	t.Helper()
	p := &Poller{Endpoint: "test/partner", Dial: dial, Dir: "/in", Archive: &archive.Memory{}, Leases: &lease.Memory{}, Owner: "r1",
		Deliver: func(context.Context, Received) error { return nil }}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	done := make(chan error, 1)
	go func() { _, err := p.PollOnce(t.Context()); done <- err }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrListingTooLarge) {
			t.Fatalf("got %v, want ErrListingTooLarge", err)
		}
		var coded obs.Coder
		if !errors.As(err, &coded) || coded.Code() != "LISTING_TOO_LARGE" {
			t.Errorf("%v has no code for the logs", err)
		}
	case <-time.After(60 * time.Second):
		t.Fatal("the poll goes on reading the listing")
	}
	runtime.ReadMemStats(&after)
	if held := int64(after.HeapInuse) - int64(before.HeapInuse); held > 128<<20 {
		t.Errorf("the poll held %d MiB of the listing", held>>20)
	}
}

// A partner's server whose listing of the polled folder has no end, or more files than a poll
// reads, fails the poll of that endpoint, at a bound, over SFTP as over FTP.
func TestPollBoundsTheListingItReads(t *testing.T) {
	t.Run("sftp, endless", func(t *testing.T) {
		l := &longList{n: -1, name: "-orders.edi"}
		cfg := startSFTPWith(t, sftp.Handlers{FileGet: l, FilePut: l, FileCmd: l, FileList: l})
		dial, err := cfg.Dialer(testEnv)
		if err != nil {
			t.Fatal(err)
		}
		listing(t, dial)
		if n := l.listed.Load(); n > 2*MaxListedFiles {
			t.Errorf("the server was asked for %d files", n)
		}
	})
	t.Run("sftp, long names", func(t *testing.T) {
		l := &longList{n: -1, name: strings.Repeat("n", 1000)}
		cfg := startSFTPWith(t, sftp.Handlers{FileGet: l, FilePut: l, FileCmd: l, FileList: l})
		dial, err := cfg.Dialer(testEnv)
		if err != nil {
			t.Fatal(err)
		}
		listing(t, dial)
	})
	const line = "-rw-r--r-- 1 edi edi 12 Jan 15 2026 orders.edi\r\n"
	for name, c := range map[string]struct {
		mlsd bool
		line string
	}{
		"ftp LIST, endless":               {false, line},
		"ftp MLSD, endless":               {true, "type=file;size=12;modify=20260115120000; orders.edi\r\n"},
		"ftp LIST, the shortest lines":    {false, "\n"},
		"ftp LIST, a line without an end": {false, strings.Repeat("x", 4096)},
	} {
		t.Run(name, func(t *testing.T) {
			cfg, sent := endlessFTP(t, c.mlsd, -1, c.line)
			dial, err := cfg.Dialer(testEnv)
			if err != nil {
				t.Fatal(err)
			}
			listing(t, dial)
			if n := sent.Load(); n > 2*maxListingBytes {
				t.Errorf("the server sent %d MiB", n>>20)
			}
		})
	}
}

// The folders listed at one moment hold no more together than one may: the service polls many at
// once. A folder of some thousands of files is listed all the same.
func TestListingsShareABound(t *testing.T) {
	before := listed.Load()
	var large, other, small listingBound
	for _, b := range []*listingBound{&large, &other, &small} {
		b.start()
	}
	if err := large.add(50_000, maxListingsBytes-fairListingBytes); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(large.stop(), small.add(5000, fairListingBytes)); err != nil {
		t.Errorf("a folder of some thousands of files next to a large one: %v", err)
	}
	if err := other.add(10_000, 2*fairListingBytes); err != ErrListingsTooLarge || other.stop() != err {
		t.Errorf("a second large folder: %v", err)
	}
	other.end()
	// The first poll ends: there is room again, and what its session still reads counts for nothing.
	large.end()
	large.start()
	if err := large.add(1, 2*maxListingsBytes); err != nil {
		t.Error(err)
	}
	var next listingBound
	next.start()
	if err := next.add(10_000, 2*fairListingBytes); err != nil {
		t.Errorf("a large folder once the other poll is over: %v", err)
	}
	next.start() // lists again
	next.end()
	small.end()
	if n := listed.Load() - before; n != 0 {
		t.Errorf("%d bytes counted once every session ended", n)
	}
}

// A large folder under the bound is listed whole, over both.
func TestPollListsALargeFolder(t *testing.T) {
	const files = 20_000
	l := &longList{n: files, name: "-orders.edi"}
	sftpCfg := startSFTPWith(t, sftp.Handlers{FileGet: l, FilePut: l, FileCmd: l, FileList: l})
	ftpCfg, _ := endlessFTP(t, false, files, "-rw-r--r-- 1 edi edi 12 Jan 15 2026 orders.edi\r\n")
	sftpDial, err := sftpCfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	ftpDial, err := ftpCfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	for name, dial := range map[string]Dialer{"sftp": sftpDial, "ftp": ftpDial} {
		before := listed.Load()
		s, err := dial(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		for range 2 { // the bound is each listing's, not the session's
			entries, err := s.List("/in")
			if err != nil || len(entries) != files {
				t.Fatalf("%s: %d files, %v", name, len(entries), err)
			}
		}
		if listed.Load() == before {
			t.Errorf("%s: the listing of an open session is not counted", name)
		}
		_ = s.Close()
		if n := listed.Load() - before; n != 0 {
			t.Errorf("%s: %d bytes counted once the session ended", name, n)
		}
	}
}

// What a server answers on the control connection is bounded too: an answer without an end.
func TestFTPBoundsTheAnswersOfTheServer(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = c.Close() }()
		_, _ = fmt.Fprint(c, "220-welcome\r\n")
		for err == nil {
			_, err = fmt.Fprint(c, strings.Repeat("w", 1000), "\r\n")
		}
	}()
	cfg := FTPConfig{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "edi", TLS: FTPPlaintext,
		Password: secret.Ref{Env: "TEST_PASSWORD"}, Timeout: connconfig.Duration(5 * time.Second)}
	dial, err := cfg.Dialer(testEnv)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := dial(t.Context()); done <- err }()
	select {
	case err := <-done:
		if !errors.Is(err, errTooManyAnswers) {
			t.Fatalf("got %v", err)
		}
	case <-time.After(60 * time.Second):
		t.Fatal("the connection goes on reading the answer")
	}
}
