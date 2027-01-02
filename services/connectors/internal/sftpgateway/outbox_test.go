package sftpgateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// outboxSetup is a gateway with retail's out folder, a pusher into it, and an archived file.
func outboxSetup(t *testing.T, content string) (*fakeSFTPGo, *API, *remote.Pusher, archive.Ref) {
	t.Helper()
	fake := &fakeSFTPGo{key: "id.secret", files: map[string]map[string]fakeFile{"libredi-sweeper": {
		"/retail": {dir: true}, "/retail/out": {dir: true}}}}
	api := &API{URL: serve(t, fake.ServeHTTP), Key: []byte("id.secret"), Account: "libredi-sweeper"}
	store := &archive.Memory{}
	ref, _, err := store.Put(t.Context(), strings.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	return fake, api, &remote.Pusher{Dial: api.Outbox("retail"), Dir: OutDir, Archive: store,
		Retry: retry.Policy{MaxAttempts: 2, Initial: time.Millisecond, Max: time.Millisecond}}, ref
}

func (f *fakeSFTPGo) content(file string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	got, ok := f.files["libredi-sweeper"][file]
	return got.body, ok
}

// A delivery puts the file in the user's out folder, whole, under its name, and leaves nothing else
// there. Made again, as after an answer that was lost, it finds the file and sends nothing.
func TestOutboxDeliversOnce(t *testing.T) {
	content := strings.Repeat("UNB+UNOA:3'", 30_000)
	fake, _, pusher, ref := outboxSetup(t, content)
	for i := range 2 {
		d, err := pusher.Push(t.Context(), "despatch.edi", ref)
		if err != nil || d.AlreadyPresent != (i == 1) {
			t.Fatalf("delivery %d: %+v, %v", i, d, err)
		}
	}
	if got, _ := fake.content("/retail/out/despatch.edi"); got != content {
		t.Errorf("%d bytes in the folder, want %d", len(got), len(content))
	}
	if names := fake.in("libredi-sweeper", "/retail/out"); !slices.Equal(names, []string{"despatch.edi"}) {
		t.Errorf("in the folder: %v", names)
	}
}

// The longest name a delivery may have fits, with what the Pusher and then SFTPGo add to it while the file
// is written.
func TestOutboxTakesTheLongestName(t *testing.T) {
	fake, _, pusher, ref := outboxSetup(t, "UNB'")
	name := strings.Repeat("n", 200)
	if _, err := pusher.Push(t.Context(), name, ref); err != nil {
		t.Fatal(err)
	}
	if names := fake.in("libredi-sweeper", "/retail/out"); !slices.Equal(names, []string{name}) {
		t.Errorf("in the folder: %v", names)
	}
	for _, c := range fake.calls {
		_, query, _ := strings.Cut(c, "?")
		if q, err := url.ParseQuery(query); err != nil || len(path.Base(q.Get("path"))) > longestUpload {
			t.Errorf("a name too long for SFTPGo: %s", c)
		}
	}
}

// Another file under the name is never replaced: the delivery fails for good, and says so.
func TestOutboxReplacesNothing(t *testing.T) {
	fake, _, pusher, ref := outboxSetup(t, "UNB+NEW'")
	fake.files["libredi-sweeper"]["/retail/out/despatch.edi"] = fakeFile{body: "UNB+OLD'"}
	if _, err := pusher.Push(t.Context(), "despatch.edi", ref); !errors.Is(err, remote.ErrConflict) || !retry.IsPermanent(err) {
		t.Fatalf("got %v, want a conflict, for good", err)
	}
	if got, _ := fake.content("/retail/out/despatch.edi"); got != "UNB+OLD'" {
		t.Errorf("the file there is now %q", got)
	}
}

// A gateway that is full, that refuses the account, that does not answer, or that has no folder for the
// user yet is ours to set right: the delivery is tried again meanwhile, and the log says what is wrong.
func TestOutboxFailures(t *testing.T) {
	for name, c := range map[string]struct {
		user   string
		answer func(w http.ResponseWriter)
		code   string
	}{
		"a user without a folder": {user: "nobody", code: "SFTPGO_OUT_FOLDER"},
		"an account of an earlier version, without rights there": {user: "retail", code: "SFTPGO_OUT_FOLDER",
			answer: func(w http.ResponseWriter) {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":"permission denied: \"/retail/out/a.edi\""}`))
			}},
		"a gateway that is full": {user: "retail", code: "SFTPGO_FULL", answer: func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"you are not allowed to connect"}`))
		}},
		"an account refused": {user: "retail", code: "SFTPGO_ACCOUNT_REFUSED", answer: func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"the user associated with the provided api key cannot be authenticated"}`))
		}},
		"a gateway that does not answer": {user: "retail", answer: func(http.ResponseWriter) { panic(http.ErrAbortHandler) }},
	} {
		fake, api, pusher, ref := outboxSetup(t, "UNB'")
		pusher.Dial = api.Outbox(c.user)
		if c.answer != nil {
			api.URL = serve(t, func(w http.ResponseWriter, _ *http.Request) { c.answer(w) })
		}
		_, err := pusher.Push(t.Context(), "a.edi", ref)
		if err == nil || retry.IsPermanent(err) {
			t.Errorf("%s: %v, want a failure to try again", name, err)
		}
		code := ""
		if coded := obs.Coder(nil); errors.As(err, &coded) {
			code = coded.Code()
		}
		if code != c.code {
			t.Errorf("%s: the code %q, want %q", name, code, c.code)
		}
		if names := fake.in("libredi-sweeper", "/retail/out"); len(names) != 0 {
			t.Errorf("%s: left %v", name, names)
		}
	}
	_, api, pusher, ref := outboxSetup(t, "UNB'")
	api.Account = ""
	if _, err := pusher.Push(t.Context(), "a.edi", ref); !errors.Is(err, ErrNoAccount) {
		t.Errorf("without an account: %v", err)
	}
}

// However many deliveries run, those on the gateway at once stay under what it takes from an address,
// with the calls of the sweeper: one more would count against the connectors, until they are banned.
func TestOutboxDeliveriesAtOnceAreBounded(t *testing.T) {
	fake, api, pusher, ref := outboxSetup(t, "UNB'")
	var now, most atomic.Int32
	api.URL = serve(t, func(w http.ResponseWriter, r *http.Request) {
		n := now.Add(1)
		defer now.Add(-1)
		for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
		}
		time.Sleep(2 * time.Millisecond)
		fake.ServeHTTP(w, r)
	})
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Go(func() {
			if _, err := pusher.Push(t.Context(), fmt.Sprintf("%d.edi", i), ref); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if got := most.Load(); got > outboxesAtOnce || got < 2 {
		t.Errorf("%d calls at once, want several and %d at most", got, outboxesAtOnce)
	}
	if n := len(api.outboxes.slots); n != 0 {
		t.Errorf("%d sessions are still counted", n)
	}
	// The place of a session that is not closed is not taken: the next one waits, as long as it may.
	for range outboxesAtOnce {
		if _, err := api.Outbox("retail")(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	if _, err := api.Outbox("retail")(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("one more: %v, want it to wait", err)
	}
}

// Once the key or the account is refused, a backlog of deliveries does not get the connectors banned: one
// call tells them all, and another is made once the gateway forgot it, alone, before they go on.
func TestOutboxDeliveriesRestAfterARefusal(t *testing.T) {
	fake, api, pusher, ref := outboxSetup(t, "UNB'")
	var mu sync.Mutex
	refusing, calls, now := true, 0, time.Now()
	api.outboxes.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	api.URL = serve(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls++
		refuse := refusing
		mu.Unlock()
		if refuse {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"the provided api key is not valid"}`))
			return
		}
		fake.ServeHTTP(w, r)
	})
	backlog := func() (failed int) {
		var wg sync.WaitGroup
		var n atomic.Int32
		for i := range 30 {
			wg.Go(func() {
				_, err := pusher.Push(t.Context(), fmt.Sprintf("%d.edi", i), ref)
				if err == nil {
					return
				}
				n.Add(1)
				if coded := obs.Coder(nil); !errors.As(err, &coded) || coded.Code() != "SFTPGO_KEY_REFUSED" || retry.IsPermanent(err) {
					t.Errorf("got %v, want the refusal of the key, to try again", err)
				}
			})
		}
		wg.Wait()
		return int(n.Load())
	}
	later := func(d time.Duration, refuse bool) {
		mu.Lock()
		defer mu.Unlock()
		now, refusing, calls = now.Add(d), refuse, 0
	}
	for i := range 3 {
		if failed := backlog(); failed != 30 || calls != 1 {
			t.Fatalf("backlog %d: %d deliveries failed with %d calls, want 30 with one", i, failed, calls)
		}
		later(refusalPause-time.Second, true)
		if failed := backlog(); failed != 30 || calls != 0 {
			t.Fatalf("before the end of the rest: %d deliveries failed with %d calls, want 30 with none", failed, calls)
		}
		later(time.Second, i < 2)
	}
	if failed := backlog(); failed != 0 {
		t.Errorf("%d deliveries failed once the key is right", failed)
	}
}

// A gateway that refuses a large file answers before it has read it: the reason is the one reported, not
// the write that had nowhere to go.
func TestOutboxSaysWhyALargeFileIsRefused(t *testing.T) {
	_, api, pusher, ref := outboxSetup(t, strings.Repeat("UNB+UNOA:3'", 2_000_000))
	api.URL = serve(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotFound) })
	for range 5 {
		_, err := pusher.Push(t.Context(), "a.edi", ref)
		if coded := obs.Coder(nil); !errors.As(err, &coded) || coded.Code() != "SFTPGO_OUT_FOLDER" {
			t.Fatalf("got %v, want no out folder", err)
		}
	}
}

// What waits in the out folders: the files, not those being written; a user without a folder has none,
// and an account without rights there, or refused, ends the look at the first user.
func TestUntaken(t *testing.T) {
	fake, api, _, _ := outboxSetup(t, "UNB'")
	old := now.Add(-time.Hour)
	maps.Copy(fake.files["libredi-sweeper"], map[string]fakeFile{
		"/retail/out/1.edi": {body: "x", modified: now}, "/retail/out/2.edi": {body: "x", modified: old},
		"/retail/out/.3.edi.part": {body: "x", modified: old.Add(-time.Hour)}, "/retail/out/sub": {dir: true},
		"/globex": {dir: true}, "/globex/out": {dir: true}})
	users := []string{"retail", "nobody", "globex"}
	got, err := api.Untaken(t.Context(), users)
	if want := []Untaken{{"retail", 2, old}, {User: "nobody"}, {User: "globex"}}; err != nil || !slices.Equal(got, want) {
		t.Errorf("got %+v, %v, want %+v", got, err, want)
	}
	for _, c := range []struct {
		status     int
		body, code string
	}{
		{http.StatusForbidden, `{"error":"permission denied"}`, "SFTPGO_OUT_FOLDER"},
		{http.StatusBadRequest, `{"error":"the provided api key is not valid"}`, "SFTPGO_KEY_REFUSED"},
	} {
		calls := 0
		api := &API{Key: []byte("id.secret"), Account: "libredi-sweeper", URL: serve(t, func(w http.ResponseWriter, _ *http.Request) {
			calls++
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		})}
		_, err := api.Untaken(t.Context(), users)
		if coded := obs.Coder(nil); !errors.As(err, &coded) || coded.Code() != c.code || calls != 1 {
			t.Errorf("%d: %v after %d calls, want %s after one", c.status, err, calls, c.code)
		}
	}
	if _, err := (&API{}).Untaken(t.Context(), users); !errors.Is(err, ErrNoAccount) {
		t.Errorf("without an account: %v", err)
	}
}

// A gateway that fills in the middle of a delivery, its file there under its temporary name: the delivery
// ends once there is room, with the file sent once, and nothing else is left.
func TestOutboxDeliveryEndsOnceAFullGatewayHasRoom(t *testing.T) {
	fake, api, pusher, ref := outboxSetup(t, "UNB'")
	pusher.Retry.MaxAttempts = 1
	var mu sync.Mutex
	now, full, uploads := time.Now(), 0, 0
	api.outboxes.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	api.URL = serve(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if strings.HasSuffix(r.URL.Path, "/upload") {
			uploads++
		}
		refuse := strings.HasSuffix(r.URL.Path, "/move") && full < 2
		if refuse {
			full++
			now = now.Add(fullPause) // the rest of the refusal before is over
		}
		mu.Unlock()
		if refuse {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"you are not allowed to connect"}`))
			time.AfterFunc(100*time.Millisecond, func() { mu.Lock(); defer mu.Unlock(); now = now.Add(fullPause) })
			return
		}
		fake.ServeHTTP(w, r)
	})
	if _, err := pusher.Push(t.Context(), "a.edi", ref); err != nil {
		t.Fatal(err)
	}
	if names := fake.in("libredi-sweeper", "/retail/out"); !slices.Equal(names, []string{"a.edi"}) || uploads != 1 || full != 2 {
		t.Errorf("left %v after %d uploads, refused %d times", names, uploads, full)
	}
}

// An upload cut in the middle, the archive failing or the service stopping, leaves nothing under the
// name of the file, and no temporary file.
func TestOutboxLeavesNothingOfADeliveryCutShort(t *testing.T) {
	fake, _, pusher, ref := outboxSetup(t, strings.Repeat("UNB+UNOA:3'", 30_000))
	whole := pusher.Archive
	pusher.Archive = cutArchive{whole}
	if _, err := pusher.Push(t.Context(), "a.edi", ref); err == nil {
		t.Fatal("no error")
	}
	if names := fake.in("libredi-sweeper", "/retail/out"); len(names) != 0 {
		t.Errorf("left %v", names)
	}
	pusher.Archive = whole
	if _, err := pusher.Push(t.Context(), "a.edi", ref); err != nil {
		t.Errorf("then, whole: %v", err)
	}
}

// What a delivery costs does not grow with the files a partner leaves in its folder.
func TestOutboxDoesNotListTheFolder(t *testing.T) {
	fake, _, pusher, ref := outboxSetup(t, "UNB'")
	for i := range 5_000 {
		fake.files["libredi-sweeper"][fmt.Sprintf("/retail/out/%d.edi", i)] = fakeFile{body: "x"}
	}
	if _, err := pusher.Push(t.Context(), "first.edi", ref); err != nil {
		t.Fatal(err)
	}
	fake.calls = nil
	if _, err := pusher.Push(t.Context(), "a.edi", ref); err != nil {
		t.Fatal(err)
	}
	for _, c := range fake.calls {
		if strings.Contains(c, "/user/dirs") {
			t.Errorf("a listing: %s", c)
		}
	}
	if len(fake.calls) > 4 {
		t.Errorf("%d calls for a delivery: %v", len(fake.calls), fake.calls)
	}
}

// cutArchive gives the first bytes of a file, then fails.
type cutArchive struct{ archive.Archive }

func (c cutArchive) Get(ctx context.Context, ref archive.Ref) (io.ReadCloser, error) {
	whole, err := c.Archive.Get(ctx, ref)
	if err != nil {
		return nil, err
	}
	return &cutReader{ReadCloser: whole, left: 100_000}, nil
}

type cutReader struct {
	io.ReadCloser
	left int
}

func (c *cutReader) Read(p []byte) (int, error) {
	if c.left <= 0 {
		return 0, errors.New("the archive failed")
	}
	n, err := c.ReadCloser.Read(p[:min(len(p), c.left)])
	c.left -= n
	return n, err
}
