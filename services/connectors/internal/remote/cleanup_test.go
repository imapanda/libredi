package remote

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
)

// What a poll does between the intake, which has recorded the file, and the partner's folder,
// where it still is (#610): the file goes only when everything says so, and a file that stays is
// taken again as the same message.

// stubborn is a server that takes files but refuses, for a while, to have them removed or moved.
type stubborn struct {
	*fake
	removals, renames int // that many are refused
	tried             int
}

var errDenied = errors.New("permission denied")

func (s *stubborn) dial(context.Context) (Session, error) { return s, nil }

func (s *stubborn) Remove(p string) error {
	if s.tried++; s.tried <= s.removals {
		return errDenied
	}
	return s.fake.Remove(p)
}

func (s *stubborn) Rename(from, to string) error {
	if s.tried++; s.tried <= s.renames {
		return errDenied
	}
	return s.fake.Rename(from, to)
}

// A clean-up that fails is an error of the poll, and the file stays; the next polls give the
// intake the same endpoint, name and content, which its idempotency key is made of, until the
// file can go. It is never counted as a failure of the file: the intake has it.
func TestPollTakesAFileAgainAsTheSameMessageUntilItCanBeCleanedUp(t *testing.T) {
	for name, tc := range map[string]struct {
		server *stubborn
		moveTo string
	}{
		"removed": {&stubborn{fake: newFake(map[string]string{"/out/a.edi": "UNA"}), removals: 2}, ""},
		"moved":   {&stubborn{fake: newFake(map[string]string{"/out/a.edi": "UNA"}), renames: 2}, "/done"},
	} {
		t.Run(name, func(t *testing.T) {
			var delivered []Received
			var setAside []string
			p := fakePoller(tc.server.fake, &delivered)
			p.Dial, p.MoveTo, p.TakeUnstable = tc.server.dial, tc.moveTo, true
			p.Quarantine = &quarantine.Policy{Store: &quarantine.Memory{}, MaxFailures: 1,
				Quarantined: func(k quarantine.Key, code, _ string) { setAside = append(setAside, k.Name+" "+code) }}
			for poll := range 2 {
				got, err := p.PollOnce(t.Context())
				if !errors.Is(err, errDenied) || !strings.Contains(err.Error(), "clean up /out/a.edi after delivery") {
					t.Fatalf("poll %d: %v, want the failed clean-up", poll+1, err)
				}
				if len(got) != 1 || !tc.server.has("/out/a.edi") {
					t.Fatalf("poll %d: took %v, file kept: %v", poll+1, got, tc.server.has("/out/a.edi"))
				}
			}
			if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 1 || tc.server.has("/out/a.edi") {
				t.Fatalf("the clean-up works again: took %v, %v, file kept: %v", got, err, tc.server.has("/out/a.edi"))
			}
			if len(delivered) != 3 || delivered[1] != delivered[0] || delivered[2] != delivered[0] {
				t.Fatalf("delivered %+v, want the same file three times", delivered)
			}
			if len(setAside) != 0 {
				t.Fatalf("set aside %v: a file the intake recorded did not fail", setAside)
			}
			if entries, _ := tc.server.List("/done"); tc.moveTo != "" &&
				(len(entries) != 1 || !strings.HasSuffix(entries[0].Name, "-"+string(delivered[0].Ref[:12])+"-a.edi")) {
				t.Fatalf("moved to %v", entries)
			}
		})
	}
}

// A replica that lost its lease while the intake recorded the file leaves it: the other replica
// may be reading it. That replica then takes it, as the same message, and cleans it up.
func TestPollLeavesAFileWhoseLeaseIsLostBeforeItsCleanUp(t *testing.T) {
	for _, moveTo := range []string{"", "/done"} {
		t.Run("move to "+moveTo, func(t *testing.T) {
			f := newFake(map[string]string{"/out/a.edi": "UNA"})
			now := time.Unix(1_700_000_000, 0)
			leases := &lease.Memory{Now: func() time.Time { return now }}
			var delivered []Received
			poller := func(owner string) *Poller {
				p := fakePoller(f, &delivered)
				p.Owner, p.Leases, p.MoveTo, p.TakeUnstable = owner, leases, moveTo, true
				return p
			}
			slow := poller("r1")
			deliver := slow.Deliver
			slow.Deliver = func(ctx context.Context, r Received) error {
				now = now.Add(2 * time.Minute) // the intake took longer than the lease of a minute
				return deliver(ctx, r)
			}
			got, err := slow.PollOnce(t.Context())
			if !errors.Is(err, lease.ErrLost) || !strings.Contains(err.Error(), "left in place") || len(got) != 1 {
				t.Fatalf("took %v, %v; want the file left for its lost lease", got, err)
			}
			if entries, _ := f.List("/done"); !f.has("/out/a.edi") || len(entries) != 0 {
				t.Fatal("a replica without the lease cleaned the file up")
			}
			if _, err := poller("r2").PollOnce(t.Context()); err != nil || f.has("/out/a.edi") {
				t.Fatalf("the other replica: %v, file kept: %v", err, f.has("/out/a.edi"))
			}
			if len(delivered) != 2 || delivered[1] != delivered[0] {
				t.Fatalf("delivered %+v, want the same file twice", delivered)
			}
		})
	}
}

// unsure is a lease store that can no longer tell who holds a lease.
type unsure struct{ lease.Memory }

func (*unsure) Renew(context.Context, string, string, time.Duration) (bool, error) {
	return false, errors.New("the database does not answer")
}

// A lease that cannot be confirmed is no lease: the file stays, and the error says why.
func TestPollLeavesAFileWhenItCannotConfirmItsLease(t *testing.T) {
	f := newFake(map[string]string{"/out/a.edi": "UNA"})
	var delivered []Received
	p := fakePoller(f, &delivered)
	p.Leases, p.TakeUnstable = &unsure{}, true
	got, err := p.PollOnce(t.Context())
	if !errors.Is(err, lease.ErrLost) || !strings.Contains(err.Error(), "the database does not answer") || len(got) != 1 {
		t.Fatalf("took %v, %v; want the lease that could not be confirmed", got, err)
	}
	if !f.has("/out/a.edi") {
		t.Fatal("the file was removed without a lease")
	}
}

// The partner writes the file again while the intake records it: what is there now is another
// file, which nobody took. It stays, and is taken once it is stable.
func TestPollKeepsAFileWrittenAgainWhileTheIntakeRecordedIt(t *testing.T) {
	f := newFake(map[string]string{"/out/a.edi": "first"})
	a := &archive.Memory{}
	var delivered []Received
	p := fakePoller(f, &delivered)
	p.Archive = a
	deliver := p.Deliver
	p.Deliver = func(ctx context.Context, r Received) error {
		if len(delivered) == 0 {
			f.mu.Lock() // after the first check, before the second
			f.files["/out/a.edi"], f.mtime["/out/a.edi"] = "other", time.Unix(1_700_000_060, 0)
			f.mu.Unlock()
		}
		return deliver(ctx, r)
	}
	if _, err := p.PollOnce(t.Context()); err != nil { // first sighting
		t.Fatal(err)
	}
	got, err := p.PollOnce(t.Context())
	if err == nil || !strings.Contains(err.Error(), "changed while being read") || len(got) != 1 {
		t.Fatalf("took %v, %v; want the first version, and the second one left", got, err)
	}
	if !f.has("/out/a.edi") {
		t.Fatal("the second version was removed: nobody had taken it")
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("took %v, %v before the second version was stable", got, err)
	}
	if _, err := p.PollOnce(t.Context()); err != nil || f.has("/out/a.edi") {
		t.Fatalf("the stable second version: %v, file kept: %v", err, f.has("/out/a.edi"))
	}
	var contents []string
	for _, r := range delivered {
		for _, c := range []string{"first", "other"} {
			if ref, _, _ := (&archive.Memory{}).Put(t.Context(), strings.NewReader(c)); ref == r.Ref {
				contents = append(contents, c)
			}
		}
	}
	if !slices.Equal(contents, []string{"first", "other"}) {
		t.Fatalf("delivered %v, want each version once", contents)
	}
}
