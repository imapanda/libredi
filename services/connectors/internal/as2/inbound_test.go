package as2

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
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
			return retry.Later(down)
		}
		return nil
	}
	x.scan()
	if !exists(file) || exists(other) || !slices.Equal(x.recorded, []string{"13/b.edi"}) || len(x.failures) != 1 {
		t.Fatalf("recorded %v, failures %v: an endpoint that fails must keep its file and not stop the others", x.recorded, x.failures)
	}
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
		put(LeftoverAge+time.Hour, "state", "failed", "a"), put(LeftoverAge+time.Hour, "state", "pending", "a"),
		put(LeftoverAge+time.Hour, "inbox", "12", "orphan.data"), put(hiddenAge+time.Hour, "outbox", "12", ".half"),
	}
	kept := []string{
		put(LeftoverAge+time.Hour, "outcomes", "b.json"), put(time.Hour, "state", "pending", "b"),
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
