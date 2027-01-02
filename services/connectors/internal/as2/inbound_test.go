package as2

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// inboxTest is an inbox whose intake is the test.
type inboxTest struct {
	t        *testing.T
	i        *Inbox
	now      time.Time
	mu       sync.Mutex
	recorded []string // endpoint/file name
	aside    []string // endpoint/code
	failures []error
	answer   func(e Endpoint, m Message) error
}

func newInbox(t *testing.T) *inboxTest {
	x := &inboxTest{t: t, now: time.Now()}
	x.i = &Inbox{Folders: folders(t), Archive: &archive.Memory{}, Now: func() time.Time { return x.now },
		Record: func(_ context.Context, e Endpoint, m Message, ref archive.Ref, size int64) error {
			x.mu.Lock()
			defer x.mu.Unlock()
			if string(ref) != m.SHA256 || size != m.Size {
				x.t.Errorf("recorded %s, %d bytes; described as %s, %d", ref, size, m.SHA256, m.Size)
			}
			if x.answer != nil {
				if err := x.answer(e, m); err != nil {
					return err
				}
			}
			x.recorded = append(x.recorded, e.ID+"/"+m.FileName)
			return nil
		},
		SetAside: func(e Endpoint, _ Message, code string) { x.aside = append(x.aside, e.ID+"/"+code) },
		Failed:   func(_ Endpoint, err error) { x.mu.Lock(); x.failures = append(x.failures, err); x.mu.Unlock() },
	}
	return x
}

// receives is the gateway storing a message.
func (x *inboxTest) receives(endpoint, name string, at time.Time) (description string) {
	x.t.Helper()
	content := "UNB+" + name
	sum := sha256.Sum256([]byte(content))
	base := filepath.Join(x.i.Folders.inbox(), endpoint, strings.ReplaceAll(name, ".", "-"))
	writeFile(x.t, base+".data", []byte(content))
	writeJSON(x.t, base+".json", Message{MessageID: "<" + name + "@acme>", FileName: name, Size: int64(len(content)),
		SHA256: hex.EncodeToString(sum[:]), Encrypted: true, ReceivedAt: at})
	age(x.t, base+".json", at)
	return base + ".json"
}

func (x *inboxTest) scan() int {
	x.t.Helper()
	n, err := x.i.Scan(x.t.Context(), func(id string) (Endpoint, bool) {
		return Endpoint{ID: id, Name: "e" + id}, id != "99"
	})
	if err != nil {
		x.t.Fatal(err)
	}
	return n
}

func TestReceivedFilesAreRecordedOldestFirstThenRemoved(t *testing.T) {
	x := newInbox(t)
	x.receives("12", "second.edi", x.now.Add(-time.Minute))
	x.receives("12", "first.edi", x.now.Add(-2*time.Minute))
	// Still being written: the description comes last, by a rename.
	writeFile(t, filepath.Join(x.i.Folders.inbox(), "12", "later.data"), []byte("half"))
	if err := os.WriteFile(filepath.Join(x.i.Folders.inbox(), "12", ".hidden.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if n := x.scan(); n != 2 || !slices.Equal(x.recorded, []string{"12/first.edi", "12/second.edi"}) {
		t.Fatalf("%d taken: %v", n, x.recorded)
	}
	if left := listed(t, filepath.Join(x.i.Folders.inbox(), "12")); !slices.Equal(left, []string{".hidden.json", "later.data"}) {
		t.Errorf("left: %v", left)
	}
	if x.scan() != 0 || len(x.recorded) != 2 {
		t.Errorf("taken again: %v", x.recorded)
	}
}

// The partner has its receipt: whatever happens, the file is recorded or a person is told.
func TestAFileIsNeverLostNorRecordedAlone(t *testing.T) {
	x := newInbox(t)
	file := x.receives("12", "a.edi", x.now)
	other := x.receives("13", "b.edi", x.now)
	down := errors.New("the api does not answer")
	x.answer = func(e Endpoint, _ Message) error {
		if e.ID == "12" {
			return down
		}
		return nil
	}
	x.scan()
	if !exists(file) || exists(other) || !slices.Equal(x.recorded, []string{"13/b.edi"}) || len(x.failures) != 1 {
		t.Fatalf("recorded %v, failures %v: an endpoint that fails must keep its file and not stop the others", x.recorded, x.failures)
	}
	x.now = x.now.Add(pauseFirst + time.Second)
	// A quota: nothing is tried before the time the api gave.
	tries := 0
	x.answer = func(Endpoint, Message) error { tries++; return retry.After(down, time.Minute) }
	x.scan()
	x.scan()
	if tries != 1 || !exists(file) {
		t.Fatalf("%d tries within the wait", tries)
	}
	x.now = x.now.Add(2 * time.Minute)
	x.answer = nil
	if x.scan() != 1 || exists(file) {
		t.Errorf("not taken once the wait is over: %v", x.recorded)
	}
	// A replica that stopped between the record and the removal: recorded again, which the intake knows
	// by the key.
	if MessageKey("<a.edi@acme>") != MessageKey("<a.edi@acme>") || MessageKey("<a.edi@acme>") == MessageKey("<b.edi@acme>") {
		t.Error("the key of a message is not its own")
	}
}

func TestAFileThatCannotBeRecordedIsSetAsideForAPerson(t *testing.T) {
	for name, c := range map[string]struct {
		spoil func(x *inboxTest, description string)
		code  string
	}{
		"refused for good": {func(x *inboxTest, _ string) {
			x.answer = func(Endpoint, Message) error { return retry.Permanent(errors.New("413")) }
		}, CodeRefused},
		"over the limit": {func(x *inboxTest, _ string) { x.i.Archive = archive.Limit(x.i.Archive, 3) }, CodeRefused},
		"changed on the disk": {func(x *inboxTest, description string) {
			writeFile(x.t, strings.TrimSuffix(description, ".json")+".data", []byte("something else"))
		}, CodeDamaged},
		"content gone": {func(x *inboxTest, description string) {
			_ = os.Remove(strings.TrimSuffix(description, ".json") + ".data")
		}, CodeDamaged},
		"description that does not read": {func(x *inboxTest, description string) { writeFile(x.t, description, []byte("{")) }, CodeDamaged},
	} {
		t.Run(name, func(t *testing.T) {
			x := newInbox(t)
			bad := x.receives("12", "bad.edi", x.now.Add(-time.Hour))
			c.spoil(x, bad)
			x.scan()
			x.i.Archive, x.answer = &archive.Memory{}, nil
			x.receives("12", "good.edi", x.now)
			x.scan()
			if !slices.Equal(x.aside, []string{"12/" + c.code}) || !slices.Equal(x.recorded, []string{"12/good.edi"}) {
				t.Errorf("set aside %v, recorded %v", x.aside, x.recorded)
			}
			if exists(bad) || !exists(filepath.Join(x.i.Folders.setAside(), "12", filepath.Base(bad))) {
				t.Error("the file is not kept aside")
			}
		})
	}
}

func TestFilesOfAnEndpointTheApiDoesNotHaveStay(t *testing.T) {
	x := newInbox(t)
	file := x.receives("99", "a.edi", x.now)
	x.receives("not-an-id", "b.edi", x.now)
	if x.scan() != 0 || !exists(file) || len(x.failures) != 1 {
		t.Errorf("recorded %v, failures %v", x.recorded, x.failures)
	}
}

// A partner that sends thousands of files takes its turn.
func TestAFileThatLeadsToABugStopsItsEndpointAlone(t *testing.T) {
	x := newInbox(t)
	x.receives("12", "first.edi", x.now.Add(-3*time.Minute))
	kept := x.receives("12", "bug.edi", x.now.Add(-2*time.Minute))
	x.receives("13", "other.edi", x.now.Add(-time.Minute))
	x.answer = func(_ Endpoint, m Message) error {
		if m.FileName == "bug.edi" {
			panic("a bug")
		}
		return nil
	}
	if n := x.scan(); n != 2 || !exists(kept) {
		t.Errorf("%d files taken, the one of the bug is kept: %v", n, exists(kept))
	}
	var bug *obs.PanicError
	if len(x.failures) != 1 || !errors.As(x.failures[0], &bug) {
		t.Errorf("failures %v, want the bug", x.failures)
	}
}

func TestAScanIsBoundedForEachEndpoint(t *testing.T) {
	x := newInbox(t)
	for n := range batch + 5 {
		x.receives("12", fmt.Sprintf("f%04d.edi", n), x.now.Add(time.Duration(n)*time.Millisecond))
	}
	x.receives("13", "other.edi", x.now)
	if n := x.scan(); n != batch+1 {
		t.Errorf("%d taken at once", n)
	}
	if n := x.scan(); n != 5 {
		t.Errorf("then %d", n)
	}
}

func TestCleanRemovesOnlyWhatIsLeftBehind(t *testing.T) {
	f, now := folders(t), time.Now()
	put := func(old time.Duration, parts ...string) string {
		name := filepath.Join(append([]string{f.Exchange}, parts...)...)
		writeFile(t, name, []byte("x"))
		age(t, name, now.Add(-old))
		return name
	}
	gone := []string{
		put(OutcomeAge+time.Hour, "outcomes", "a.json"), put(LeftoverAge+time.Hour, "relayed", "a"),
		put(LeftoverAge+time.Hour, "state-gone", "resend", "a"),
		put(LeftoverAge+time.Hour, "inbox", "12", "orphan.data"), put(hiddenAge+time.Hour, "outbox", "12", ".half"),
	}
	kept := []string{
		put(LeftoverAge+time.Hour, "outcomes", "b.json"), put(OutcomeAge*2, "state", "pending", "b"),
		// What waits is never old enough: the gateway or the api may have been down for weeks.
		put(OutcomeAge*2, "inbox", "12", "c.data"), put(OutcomeAge*2, "inbox", "12", "c.json"),
		put(OutcomeAge*2, "outbox", "12", "key|a.edi"), put(OutcomeAge*2, "set-aside", "12", "d.data"),
		put(time.Hour, "outbox", "12", ".writing"),
	}
	n, err := Clean(t.Context(), f, now)
	if err != nil || n != len(gone) {
		t.Errorf("%d removed, %v; want %d", n, err, len(gone))
	}
	for _, name := range gone {
		if exists(name) {
			t.Errorf("still there: %s", name)
		}
	}
	for _, name := range kept {
		if !exists(name) {
			t.Errorf("removed: %s", name)
		}
	}
	toSend, received := Backlog(f, now)
	if toSend < OutcomeAge || received < OutcomeAge {
		t.Errorf("the backlog says %v to send, %v received", toSend, received)
	}
	if toSend, received := Backlog(folders(t), now); toSend != 0 || received != 0 {
		t.Errorf("empty folders: %v, %v", toSend, received)
	}
}

// Each try reads and archives a file first: with the api down, hundreds of endpoints would do it every
// few seconds, for hours.
func TestAnAPIThatIsDownIsAskedLessAndLessOften(t *testing.T) {
	x := newInbox(t)
	for n := range 20 {
		x.receives(strconv.Itoa(100+n), "a.edi", x.now)
	}
	tries := 0
	x.answer = func(Endpoint, Message) error { tries++; return retry.Later(errors.New("connection refused")) }
	began := x.now
	for x.now.Before(began.Add(time.Hour)) { // as the gateway's loop does
		if x.i.Any() {
			x.scan()
		}
		x.now = x.now.Add(3 * time.Second)
	}
	if tries == 0 || tries > 20*4 {
		t.Errorf("%d tries in an hour", tries)
	}
	// Up again: within five minutes everything is taken, and the next failure starts from the beginning.
	x.answer = nil
	for range 110 {
		x.scan()
		x.now = x.now.Add(3 * time.Second)
	}
	if len(x.recorded) != 20 || x.i.fails != 0 {
		t.Errorf("%d recorded, %d fails", len(x.recorded), x.i.fails)
	}
}

// An archive that is full is so for every endpoint.
func TestAnArchiveThatIsFullIsAskedLessAndLessOften(t *testing.T) {
	x := newInbox(t)
	for n := range 20 {
		x.receives(strconv.Itoa(100+n), "a.edi", x.now)
	}
	full := &fullArchive{}
	x.i.Archive = full
	began := x.now
	for x.now.Before(began.Add(time.Hour)) {
		if x.i.Any() {
			x.scan()
		}
		x.now = x.now.Add(3 * time.Second)
	}
	if n := full.tries.Load(); n == 0 || n > 20*4 {
		t.Errorf("%d tries in an hour", n)
	}
	if len(x.aside) != 0 {
		t.Errorf("set aside: %v", x.aside)
	}
}

type fullArchive struct {
	archive.Memory
	tries atomic.Int32
}

func (a *fullArchive) Put(context.Context, io.Reader) (archive.Ref, int64, error) {
	a.tries.Add(1)
	return "", 0, fmt.Errorf("%w: no space left on device", archive.ErrUnavailable)
}

func TestWhatAnotherReplicaTookIsNotADamagedFile(t *testing.T) {
	x := newInbox(t)
	folder := filepath.Join(x.i.Folders.inbox(), "12")
	e := Endpoint{ID: "12", Name: "e12"}
	// The description is listed, then gone.
	if err := x.i.take(t.Context(), e, folder, "gone.json"); err != nil {
		t.Errorf("gone meanwhile: %v", err)
	}
	// The content is gone and its description stays: damaged, and a person is told.
	description := x.receives("12", "a.edi", x.now)
	if err := os.Remove(strings.TrimSuffix(description, ".json") + ".data"); err != nil {
		t.Fatal(err)
	}
	if err := x.i.take(t.Context(), e, folder, filepath.Base(description)); err != nil || !slices.Equal(x.aside, []string{"12/" + CodeDamaged}) {
		t.Errorf("%v, aside %v", err, x.aside)
	}
	// The name of another file, which the gateway never writes: not read.
	description = x.receives("12", "b.edi", x.now)
	data := strings.TrimSuffix(description, ".json") + ".data"
	secret := filepath.Join(t.TempDir(), "secret")
	writeFile(t, secret, []byte("UNB+b.edi"))
	if err := errors.Join(os.Remove(data), os.Symlink(secret, data)); err != nil {
		t.Fatal(err)
	}
	if err := x.i.take(t.Context(), e, folder, filepath.Base(description)); err != nil || len(x.aside) != 2 || len(x.recorded) != 0 {
		t.Errorf("%v, aside %v, recorded %v", err, x.aside, x.recorded)
	}
}

func TestADiskThatDoesNotAnswerDamagesNoFile(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads everything")
	}
	x := newInbox(t)
	description := x.receives("12", "a.edi", x.now)
	if err := os.Chmod(description, 0); err != nil {
		t.Fatal(err)
	}
	x.scan()
	if len(x.aside) != 0 || len(x.failures) != 1 || !exists(description) {
		t.Errorf("aside %v, failures %v", x.aside, x.failures)
	}
}
