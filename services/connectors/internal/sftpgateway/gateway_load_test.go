package sftpgateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

/*
 * The intake under load and failure, on SFTPGo itself (gateway_test.go says how it runs). In CI the
 * numbers are small; LIBREDI_TEST_GATEWAY_LOAD=full runs them as the gateway must stand them: 200
 * partners at once, and one partner's 10,000 files. What is checked is counted, not timed.
 */

// load gives the numbers of the run: the partners at once, the files of the busy one, and how long it
// may take.
func load(t *testing.T) (partners, files int, patience time.Duration) {
	t.Helper()
	if os.Getenv("LIBREDI_TEST_GATEWAY_LOAD") == "full" {
		return 200, 10_000, 20 * time.Minute
	}
	return 20, 300, 2 * time.Minute
}

// crowd names n partners, whose folders scripts/test-sftp-intake.sh made, and makes their users.
func (g gateway) crowd(t *testing.T, prefix string, n int) []string {
	t.Helper()
	users := []string{}
	for i := range n {
		users = append(users, prefix+strconv.Itoa(i))
	}
	g.like(t, "renames", nil, users...)
	return users
}

// dialPatiently logs in as a client does whose connection is refused: again, a little later.
func (g gateway) dialPatiently(user string) (c *sftp.Client, err error) {
	for deadline := time.Now().Add(2 * time.Minute); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		if c, err = g.dial(user); err == nil {
			return c, nil
		}
	}
	return nil, err
}

// count is how many messages there are.
func (l *ledger) count() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.got)
}

// every checks that a user's uploads are each recorded once, by their names.
func every(t *testing.T, in *ledger, user string, want int) {
	t.Helper()
	got := in.of(user)
	seen := map[string]bool{}
	for _, u := range got {
		seen[u.Path] = true
	}
	if len(got) != want || len(seen) != want {
		t.Errorf("%s: %d messages for %d files, want %d", user, len(got), len(seen), want)
	}
}

// Every partner uploads at once while one of them sends thousands of files, the intake is slow, and
// it fails one call in ten. Every file becomes one message: through the hook, or through the sweeper
// for those the hook could not take.
func TestGatewayLoadEveryFileIsOneMessage(t *testing.T) {
	g := testGateway(t)
	partners, files, patience := load(t)
	in := &ledger{}
	var calls atomic.Int64
	slow := &faulty{ledger: in, fail: func() bool { return calls.Add(1)%10 == 0 }, delay: 5 * time.Millisecond}
	users := append([]string{"busy"}, g.crowd(t, "p", partners)...)
	hook, sweeper, logs := g.intakeOf(slow, users...)
	g.hookServer(t, hook)

	var wg sync.WaitGroup
	upload := func(user string, n int) {
		c, err := g.dialPatiently(user)
		if err != nil {
			t.Errorf("%s logs in: %v", user, err)
			return
		}
		defer func() { _ = c.Close() }()
		for i := range n {
			if err := put(c, fmt.Sprintf("/in/%s-%05d.edi", user, i), fmt.Sprintf("UNB+%s+%d'", user, i)); err != nil {
				t.Errorf("%s, file %d: %v", user, i, err)
				return
			}
		}
	}
	wg.Go(func() { upload("busy", files) })
	for _, user := range users[1:] {
		wg.Go(func() { upload(user, 5) })
	}
	wg.Wait()
	slow.heal()
	byHook, sweeps := in.count(), 0
	within(t, patience, "every file is recorded", func() bool {
		sweeps++
		if _, err := sweeper.Sweep(t.Context()); err != nil && t.Context().Err() == nil {
			t.Logf("sweep %d: %v", sweeps, err)
		}
		return len(in.of("busy")) >= files && in.count() >= files+5*partners
	})
	every(t, in, "busy", files)
	for _, user := range users[1:] {
		every(t, in, user, 5)
	}
	c := g.login(t, "busy")
	eventually(t, "nothing is left to take", func() bool {
		return len(names(t, c, InDir)) == 0 && len(names(t, c, WaitingDir)) == 0
	})
	t.Logf("%d files, %d of them through the hook at once, %d calls of the intake, %d sweeps, a log of %d KB",
		in.count(), byHook, calls.Load(), sweeps, logs.Len()>>10)
}

// The connectors down for long while every partner uploads: everything waits, and is taken afterwards
// with a bounded number of calls at once.
func TestGatewayLoadAfterAnOutage(t *testing.T) {
	g := testGateway(t)
	partners, files, patience := load(t)
	users := append([]string{"outage"}, g.crowd(t, "q", partners)...)
	for _, user := range users {
		n := 3
		if user == "outage" {
			n = files
		}
		c, err := g.dialPatiently(user)
		if err != nil {
			t.Fatal(err)
		}
		for i := range n {
			// Refused while the one before is on its way to /in/.waiting, the client sends it again.
			err := put(c, "/in/orders.edi", fmt.Sprintf("UNB+%s+%d'", user, i))
			for try := 0; errors.Is(err, os.ErrPermission) && try < 500; try++ {
				time.Sleep(10 * time.Millisecond)
				err = put(c, "/in/orders.edi", fmt.Sprintf("UNB+%s+%d'", user, i))
			}
			if err != nil {
				t.Fatalf("%s, file %d: %v", user, i, err)
			}
		}
		_ = c.Close()
	}
	in := &ledger{}
	crowd := &atOnce{ledger: in}
	_, sweeper, _ := g.intakeOf(crowd, users...)
	start := time.Now()
	within(t, patience, "every file is recorded", func() bool {
		if _, err := sweeper.Sweep(t.Context()); err != nil {
			t.Log(err)
		}
		return in.count() >= files+3*partners
	})
	for _, user := range users {
		want := 3
		if user == "outage" {
			want = files
		}
		got := in.of(user)
		if len(got) != want {
			t.Errorf("%s: %d messages, want %d", user, len(got), want)
		}
		for i, u := range got {
			if string(u.Ref) != sha256Hex(fmt.Sprintf("UNB+%s+%d'", user, i)) {
				t.Errorf("%s: message %d is not its file %d: the order is lost", user, i, i)
				break
			}
		}
	}
	t.Logf("%d files sent in %v, %d calls of the intake at once at most", in.count(), time.Since(start).Round(time.Second), crowd.most.Load())
	if most := crowd.most.Load(); most > 4 {
		t.Errorf("%d calls of the intake at once after the outage", most)
	}
}

// A partner that goes away in the middle of a file leaves nothing to record: neither its real name nor
// its temporary one. Coming back, it sends the whole file.
func TestGatewayAPartnerThatDisconnects(t *testing.T) {
	g := testGateway(t)
	in := &ledger{}
	hook, sweeper, _ := g.intakeOf(in, "disconnects")
	g.hookServer(t, hook)
	for _, name := range []string{"/in/cut.edi", "/in/cut-2.edi.filepart"} {
		conn, err := ssh.Dial("tcp", g.addr, g.config("disconnects"))
		if err != nil {
			t.Fatal(err)
		}
		c, err := sftp.NewClient(conn)
		if err != nil {
			t.Fatal(err)
		}
		f, err := c.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.Copy(f, bytes.NewReader(make([]byte, 300_000))); err != nil {
			t.Fatal(err)
		}
		_ = conn.Close() // neither the file nor the session is closed
	}
	c := g.login(t, "disconnects")
	eventually(t, "the files cut short are gone", func() bool { return len(names(t, c, InDir)) == 0 })
	if err := errors.Join(put(c, "/in/cut.edi", "UNB+WHOLE'"), put(c, "/in/cut-2.edi.filepart", "UNB+WHOLE2'"),
		c.Rename("/in/cut-2.edi.filepart", "/in/cut-2.edi")); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the whole files are recorded", func() bool { return len(names(t, c, ProcessedDir)) == 2 })
	if _, err := sweeper.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	refs := []string{}
	for _, u := range in.of("disconnects") {
		refs = append(refs, string(u.Ref))
	}
	slices.Sort(refs)
	want := []string{sha256Hex("UNB+WHOLE'"), sha256Hex("UNB+WHOLE2'")}
	slices.Sort(want)
	if !slices.Equal(refs, want) {
		t.Errorf("recorded %v, want the two whole files", refs)
	}
}

// What a sweep costs does not grow with the files already taken: 20,000 of them stay in /in/.processed.
func TestGatewaySweepDoesNotReadTheFilesTaken(t *testing.T) {
	g := testGateway(t)
	_, sweeper, _ := g.intakeOf(&ledger{}, "history")
	counted := &countingTransport{}
	sweeper.API.Client = &http.Client{Transport: counted, Timeout: time.Minute}
	if _, err := sweeper.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n, read := counted.calls.Load(), counted.read.Load(); n > 2 || read > 4096 {
		t.Errorf("%d calls and %d bytes to look at a user with nothing to send: %s", n, read, counted.paths())
	}
}

// faulty is an intake that is slow and fails some calls until it is healed.
type faulty struct {
	*ledger
	fail   func() bool
	delay  time.Duration
	healed atomic.Bool
}

func (f *faulty) heal() { f.healed.Store(true) }

func (f *faulty) Receive(ctx context.Context, u Upload) (string, error) {
	if !f.healed.Load() {
		time.Sleep(f.delay)
		if f.fail() {
			return "", errors.New("intake answered 503")
		}
	}
	return f.ledger.Receive(ctx, u)
}

// atOnce counts the calls of the intake at once.
type atOnce struct {
	*ledger
	now, most atomic.Int64
}

func (a *atOnce) Receive(ctx context.Context, u Upload) (string, error) {
	n := a.now.Add(1)
	defer a.now.Add(-1)
	for m := a.most.Load(); n > m && !a.most.CompareAndSwap(m, n); m = a.most.Load() {
	}
	time.Sleep(time.Millisecond)
	return a.ledger.Receive(ctx, u)
}

// countingTransport counts the calls of SFTPGo's API and what they read.
type countingTransport struct {
	calls, read atomic.Int64
	mu          sync.Mutex
	asked       []string
}

func (c *countingTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	c.calls.Add(1)
	c.mu.Lock()
	c.asked = append(c.asked, r.Method+" "+r.URL.RequestURI())
	c.mu.Unlock()
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err == nil {
		resp.Body = &countedBody{resp.Body, &c.read}
	}
	return resp, err
}

func (c *countingTransport) paths() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.asked, ", ")
}

type countedBody struct {
	io.ReadCloser
	n *atomic.Int64
}

func (b *countedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.n.Add(int64(n))
	return n, err
}

// The deliveries of a busy hour: thousands for a partner that never takes its files, and a few for each
// of the others, which come every 2 seconds, take theirs and delete them. All of them connected at once
// fill the gateway, and the deliveries refused then are tried again, as their jobs do. Each file is taken
// once, whole, and the folder that fills slows nobody down.
func TestGatewayLoadDeliveries(t *testing.T) {
	g := testGateway(t)
	partners, files, patience := load(t)
	const each, atOnce = 5, 8
	users := g.crowd(t, "r", partners)
	store := &archive.Memory{}
	api := &API{URL: g.api, Key: g.sweeperKey, Account: "libredi-sweeper"}
	type delivery struct{ user, name string }
	todo := make(chan delivery)
	content := func(user, name string) string { return "UNB+" + user + "+" + name + "'" }
	deadline := time.Now().Add(patience)

	// visit is a partner's job: it takes what is there, deletes it, and leaves.
	visit := func(user string, taken map[string]bool) error {
		c, err := g.dialPatiently(user)
		if err != nil {
			return fmt.Errorf("log in: %w", err)
		}
		defer func() { _ = c.Close() }()
		entries, err := c.ReadDir(OutDir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if !Recordable(InDir + "/" + e.Name()) { // a name that is not final
				continue
			}
			name := path.Join(OutDir, e.Name())
			f, err := c.Open(name)
			if err != nil {
				return fmt.Errorf("take %s: %w", name, err)
			}
			got, err := io.ReadAll(f)
			_ = f.Close()
			if err != nil || string(got) != content(user, e.Name()) || taken[e.Name()] {
				return fmt.Errorf("%s: %q, %w; taken before: %v", name, got, err, taken[e.Name()])
			}
			if err := c.Remove(name); err != nil {
				return fmt.Errorf("delete %s: %w", name, err)
			}
			taken[e.Name()] = true
		}
		return nil
	}
	var partnersDone, deliveries sync.WaitGroup
	for _, user := range users {
		partnersDone.Go(func() {
			taken := map[string]bool{}
			for ; len(taken) < each; time.Sleep(2 * time.Second) {
				if err := visit(user, taken); err != nil || time.Now().After(deadline) {
					t.Errorf("%s has %d files, want %d: %v", user, len(taken), each, err)
					return
				}
			}
		})
	}
	began := time.Now()
	var again atomic.Int64
	for range atOnce {
		deliveries.Go(func() {
			for d := range todo {
				ref, _, err := store.Put(t.Context(), strings.NewReader(content(d.user, d.name)))
				if err != nil {
					t.Error(err)
					continue
				}
				pusher := &remote.Pusher{Dial: api.Outbox(d.user), Dir: OutDir, Archive: store,
					Retry: retry.Policy{MaxAttempts: 2, Initial: 100 * time.Millisecond, Max: time.Second}}
				for {
					if _, err = pusher.Push(t.Context(), d.name, ref); err == nil || retry.IsPermanent(err) || time.Now().After(deadline) {
						break
					}
					again.Add(1)
					time.Sleep(time.Second)
				}
				if err != nil {
					t.Errorf("%s for %s: %v", d.name, d.user, err)
				}
			}
		})
	}
	for i := range files {
		todo <- delivery{"never-collects", fmt.Sprintf("%05d.edi", i)}
		if n := i / 2; i%2 == 0 && n < each*partners {
			todo <- delivery{users[n%partners], fmt.Sprintf("%05d.edi", n)}
		}
	}
	for n := files/2 + files%2; n < each*partners; n++ {
		todo <- delivery{users[n%partners], fmt.Sprintf("%05d.edi", n)}
	}
	close(todo)
	deliveries.Wait()
	took := time.Since(began)
	partnersDone.Wait()
	if left := names(t, g.login(t, "never-collects"), OutDir); len(left) != files {
		t.Errorf("%d files wait for the partner that takes none, want %d", len(left), files)
	}
	t.Logf("%d deliveries, %d at once, in %v, %d tries refused or failed; %d partners come for %d files each, and %d files wait for one that takes none",
		files+each*partners, atOnce, took.Round(time.Second/10), again.Load(), partners, each, files)
}
