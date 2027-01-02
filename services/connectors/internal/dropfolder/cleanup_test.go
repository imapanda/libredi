package dropfolder

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
)

// What a scan does between the intake, which has recorded the file, and the folder, where it
// still is (#610).

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

var t0 = time.Date(2030, 10, 15, 8, 30, 0, 0, time.UTC)

// writeAt writes a file as if at that time: two writes of a test may be within one tick of the
// file system's clock.
func writeAt(t *testing.T, path, content string, at time.Time) {
	t.Helper()
	write(t, path, content)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, a archive.Archive, ref archive.Ref) string {
	t.Helper()
	r, err := a.Get(t.Context(), ref)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = r.Close() }()
	b, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The ERP exports again, under the same name, while the intake records the first export: the
// second one stays for the next scan. Moved to the done folder, nobody would ever take it.
func TestAFileWrittenAgainWhileTheIntakeRecordedItIsNotLost(t *testing.T) {
	for _, pickup := range []string{PickupStable, PickupMarker} {
		t.Run(pickup, func(t *testing.T) {
			dir := t.TempDir()
			p := filepath.Join(dir, "despatch.csv")
			a := &archive.Memory{}
			var delivered []string
			w := &Watcher{Config: Config{Dir: dir, Pickup: pickup}, Archive: a, Leases: &lease.Memory{}, Owner: "r1",
				Deliver: func(_ context.Context, r Received) error {
					if delivered = append(delivered, read(t, a, r.Ref)); len(delivered) == 1 {
						writeAt(t, p, "second export, half", t0.Add(time.Minute))
					}
					return nil
				}}
			writeAt(t, p, "first export", t0)
			if pickup == PickupMarker {
				writeAt(t, p+".ok", "", t0)
			} else if _, err := w.Scan(t.Context()); err != nil { // first sighting
				t.Fatal(err)
			}
			got, err := w.Scan(t.Context())
			if said := err != nil && strings.Contains(err.Error(), "until its marker"); len(got) != 1 || said != (pickup == PickupMarker) || said != (err != nil) {
				t.Fatalf("took %v, %v; want the first export, and the second one left", got, err)
			}
			if !slices.Contains(files(t, dir), "despatch.csv") {
				t.Fatalf("the folder holds %v: the second export left it unread", files(t, dir))
			}
			// Still being written: the marker of the first export, or a first sight of its size, says
			// nothing of it.
			if _, err := w.Scan(t.Context()); len(delivered) != 1 || err != nil {
				t.Fatalf("delivered %q, %v; want the half-written export left", delivered, err)
			}
			writeAt(t, p, "second export", t0.Add(2*time.Minute))
			if pickup == PickupMarker {
				writeAt(t, p+".ok", "", t0.Add(2*time.Minute))
			}
			for range 2 { // seen, then stable
				if _, err := w.Scan(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			if !slices.Equal(delivered, []string{"first export", "second export"}) {
				t.Fatalf("delivered %q, want each export once", delivered)
			}
			if got := files(t, dir); !slices.Equal(got, []string{"done/despatch.csv"}) {
				t.Fatalf("the folder holds %v at the end", got)
			}
		})
	}
}

// The date of a marker says nothing: a script that copies the same marker beside each file, with its
// times, gives one that is years older than the file it announces.
func TestAMarkerAnnouncesItsFileWhateverItsDate(t *testing.T) {
	for name, date := range map[string]time.Time{"older": t0.AddDate(-2, 0, 0), "the same": t0, "newer": t0.Add(time.Minute)} {
		t.Run(name, func(t *testing.T) {
			dir, a := t.TempDir(), &archive.Memory{}
			p := filepath.Join(dir, "despatch.csv")
			w := &Watcher{Config: Config{Dir: dir, Pickup: PickupMarker}, Archive: a,
				Deliver: func(context.Context, Received) error { return nil }}
			writeAt(t, p, "export", t0)
			writeAt(t, p+".ok", "", date)
			if got, err := w.Scan(t.Context()); err != nil || len(got) != 1 {
				t.Fatalf("took %v, %v; want the file", got, err)
			}
			if got := files(t, dir); !slices.Equal(got, []string{"done/despatch.csv"}) {
				t.Fatalf("the folder holds %v at the end", got)
			}
		})
	}
}

// An ERP that exports again, file and marker, while the intake records the first export has announced
// the second one: its marker stays, and the next scan takes it. The marker is written over, or is
// another file, with the times of the first one each time.
func TestTheMarkerOfAFileWrittenAgainStays(t *testing.T) {
	for name, before := range map[string]func(marker string) error{
		"written over": func(string) error { return nil },
		"replaced":     os.Remove,
	} {
		t.Run(name, func(t *testing.T) {
			dir, a := t.TempDir(), &archive.Memory{}
			p := filepath.Join(dir, "despatch.csv")
			var delivered []string
			w := &Watcher{Config: Config{Dir: dir, Pickup: PickupMarker}, Archive: a,
				Deliver: func(_ context.Context, r Received) error {
					if delivered = append(delivered, read(t, a, r.Ref)); len(delivered) == 1 {
						time.Sleep(20 * time.Millisecond) // the clock of a file system ticks every few ms
						writeAt(t, p, "second export", t0.Add(time.Minute))
						if err := before(p + ".ok"); err != nil {
							t.Error(err)
						}
						writeAt(t, p+".ok", "", t0)
					}
					return nil
				}}
			writeAt(t, p, "first export", t0)
			writeAt(t, p+".ok", "", t0)
			if got, err := w.Scan(t.Context()); err != nil || len(got) != 1 {
				t.Fatalf("took %v, %v; want the first export, and the second one left", got, err)
			}
			if _, err := w.Scan(t.Context()); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(delivered, []string{"first export", "second export"}) {
				t.Fatalf("delivered %q, want each export once", delivered)
			}
		})
	}
}

// A replica that lost its lease while the intake recorded the file leaves it to the other one,
// which gives the intake the same content: the same message.
func TestAFileWhoseLeaseIsLostBeforeItsMoveStays(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "invoice.csv"), "a;b")
	write(t, filepath.Join(dir, "invoice.csv.ok"), "")
	now := time.Unix(1_700_000_000, 0)
	leases := &lease.Memory{Now: func() time.Time { return now }}
	var delivered []Received
	late := 2 * time.Minute // the first intake takes longer than the lease of a minute
	scan := func(owner string) ([]Received, error) {
		w := &Watcher{Config: Config{Dir: dir, Pickup: PickupMarker}, Archive: &archive.Memory{}, Leases: leases, Owner: owner,
			Deliver: func(_ context.Context, r Received) error {
				now, late = now.Add(late), 0
				delivered = append(delivered, r)
				return nil
			}}
		return w.Scan(t.Context())
	}
	if got, err := scan("r1"); !errors.Is(err, lease.ErrLost) || len(got) != 1 {
		t.Fatalf("took %v, %v; want the lease lost", got, err)
	}
	if got := files(t, dir); !slices.Equal(got, []string{"invoice.csv", "invoice.csv.ok"}) {
		t.Fatalf("a replica without the lease touched the folder: %v", got)
	}
	if _, err := scan("r2"); err != nil {
		t.Fatal(err)
	}
	if got := files(t, dir); !slices.Equal(got, []string{"done/invoice.csv"}) {
		t.Fatalf("the folder holds %v at the end", got)
	}
	if len(delivered) != 2 || delivered[1] != delivered[0] {
		t.Fatalf("delivered %+v, want the same file twice", delivered)
	}
}
