package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	connconfig "github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// toxiproxy is a fault in front of a real server, through Toxiproxy's API
// (scripts/test-connectors-resilience.sh starts both in containers).
type toxiproxy struct {
	t     *testing.T
	api   string // http://toxiproxy:8474
	proxy string // the proxy's name
}

func (x toxiproxy) call(method, path string, body any) {
	x.t.Helper()
	var b bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&b).Encode(body)
	}
	// Not the test's context: the cleanup, after the test, removes the toxics too.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, x.api+path, &b)
	if err != nil {
		x.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		x.t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 300 && !(method == http.MethodDelete && resp.StatusCode == http.StatusNotFound) {
		x.t.Fatalf("toxiproxy %s %s: %d", method, path, resp.StatusCode)
	}
}

func (x toxiproxy) toxic(name, kind string, attributes map[string]any, on bool) {
	for _, stream := range []string{"upstream", "downstream"} {
		id := name + "-" + stream
		if on {
			x.call(http.MethodPost, "/proxies/"+x.proxy+"/toxics",
				map[string]any{"name": id, "type": kind, "stream": stream, "toxicity": 1, "attributes": attributes})
		} else {
			x.call(http.MethodDelete, "/proxies/"+x.proxy+"/toxics/"+id, nil)
		}
	}
}

// partition drops every byte while the connections stay open: Toxiproxy's timeout toxic with
// no timeout.
func (x toxiproxy) partition(on bool) {
	x.toxic("partition", "timeout", map[string]any{"timeout": 0}, on)
}

func (x toxiproxy) slow(bytesPerSecond int) {
	x.toxic("slow", "bandwidth", nil, false)
	if bytesPerSecond > 0 {
		x.toxic("slow", "bandwidth", map[string]any{"rate": max(bytesPerSecond/1024, 1)}, true)
	}
}

// containerConfig is the configuration of the OpenSSH server of
// scripts/test-connectors-resilience.sh through Toxiproxy, and straight to it; ok is false when
// the test does not run there.
func containerConfig(t *testing.T) (proxied, upstream SFTPConfig, ok bool) {
	t.Helper()
	if os.Getenv("LIBREDI_TEST_TOXIPROXY") == "" {
		return proxied, upstream, false
	}
	port := func(name string) int {
		p, err := strconv.Atoi(os.Getenv(name))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return p
	}
	proxied = SFTPConfig{Host: os.Getenv("LIBREDI_TEST_SFTP_HOST"), Port: port("LIBREDI_TEST_SFTP_PORT"), User: "edi",
		Password: secret.Ref{Env: "LIBREDI_TEST_SFTP_PASSWORD"}, HostKeyFingerprint: os.Getenv("LIBREDI_TEST_SFTP_FINGERPRINT"),
		HostKeyAlgorithms: []string{ssh.KeyAlgoED25519}, // the type of the pinned key, as an endpoint should
		Timeout:           connconfig.Duration(idle)}
	upstream = proxied
	upstream.Host, upstream.Port = os.Getenv("LIBREDI_TEST_TOXIPROXY_UPSTREAM_HOST"), port("LIBREDI_TEST_TOXIPROXY_UPSTREAM_PORT")
	upstream.Timeout = connconfig.Duration(10 * time.Second)
	return proxied, upstream, true
}

// containerSFTP is the OpenSSH server behind Toxiproxy, with no toxic yet.
func containerSFTP(t *testing.T) (dial, direct Dialer, f fault, ok bool) {
	t.Helper()
	proxied, upstream, ok := containerConfig(t)
	if !ok {
		return nil, nil, nil, false
	}
	d, err := proxied.Dialer(os.Getenv)
	if err != nil {
		t.Fatal(err)
	}
	dd, err := upstream.Dialer(os.Getenv)
	if err != nil {
		t.Fatal(err)
	}
	x := toxiproxy{t: t, api: os.Getenv("LIBREDI_TEST_TOXIPROXY"), proxy: "sftp"}
	x.partition(false)
	x.slow(0)
	t.Cleanup(func() { x.partition(false); x.slow(0) })
	return d, dd, x, true
}

// The directory of the container's user that the resilience tests use, emptied first.
func containerDir(t *testing.T, direct Dialer) string {
	t.Helper()
	dir := "/in/" + strings.NewReplacer("/", "-", " ", "-").Replace(t.Name())
	s, closeSession, err := open(t.Context(), direct)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSession()
	ss, ok := s.(*sftpSession)
	if !ok {
		t.Fatal("not an SFTP session")
	}
	if err := ss.c.MkdirAll(dir); err != nil {
		t.Fatal(err)
	}
	return dir
}

// A real folder of 10,000 files (scripts/test-connectors-resilience.sh makes them in
// /in/big): a poll lists it, takes DefaultMaxFiles of them in bounded time and memory, and
// the next ones go on.
func TestPollTakesARealFolderOf10000Files(t *testing.T) {
	proxied, _, ok := containerConfig(t)
	if !ok {
		t.Skip("scripts/test-connectors-resilience.sh runs it against a real server")
	}
	proxied.Timeout = connconfig.Duration(10 * time.Second)
	dial, err := proxied.Dialer(os.Getenv)
	if err != nil {
		t.Fatal(err)
	}
	var delivered atomic.Int32
	p := resiliencePoller(dial, "/in/big", &delivered)
	p.PollTimeout = 2 * time.Minute
	for poll := 1; poll <= 3; poll++ {
		runtime.GC()
		start := time.Now()
		got, err := p.PollOnce(t.Context())
		elapsed := time.Since(start)
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		t.Logf("poll %d: %d files in %v, %d MiB in use", poll, len(got), elapsed, m.HeapInuse>>20)
		if err != nil || len(got) != DefaultMaxFiles {
			t.Fatalf("poll %d: %d files, %v; want %d", poll, len(got), err, DefaultMaxFiles)
		}
		if elapsed > time.Minute || m.HeapInuse > 64<<20 {
			t.Fatalf("poll %d: %v, %d MiB in use", poll, elapsed, m.HeapInuse>>20)
		}
	}
}

// A real folder of 60,000 files (/in/huge), more than a listing may hold: its first files are taken, on
// the connection that read them, and the next listing goes on (#793).
func TestPollTakesARealFolderOverTheLimitOfAListing(t *testing.T) {
	proxied, _, ok := containerConfig(t)
	if !ok {
		t.Skip("scripts/test-connectors-resilience.sh runs it against a real server")
	}
	proxied.Timeout = connconfig.Duration(10 * time.Second)
	dial, err := proxied.Dialer(os.Getenv)
	if err != nil {
		t.Fatal(err)
	}
	var delivered atomic.Int32
	p := resiliencePoller(dial, "/in/huge", &delivered)
	p.PollTimeout = 2 * time.Minute
	var told []int
	p.Cut = func(entries int) { told = append(told, entries) }
	for poll := 1; poll <= 3; poll++ {
		runtime.GC()
		start := time.Now()
		got, err := p.PollOnce(t.Context())
		elapsed := time.Since(start)
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		t.Logf("poll %d: %d files in %v, %d MiB in use, told of %v", poll, len(got), elapsed, m.HeapInuse>>20, told)
		if err != nil || len(got) != DefaultMaxFiles {
			t.Fatalf("poll %d: %d files, %v; want %d", poll, len(got), err, DefaultMaxFiles)
		}
		if m.HeapInuse > 128<<20 {
			t.Fatalf("poll %d: %d MiB in use", poll, m.HeapInuse>>20)
		}
		p.rest = nil // list again
	}
	if len(told) != 1 || told[0] < 10_000 || told[0] >= 60_000 {
		t.Errorf("told of %v, want once, of a part of the folder", told)
	}
}
