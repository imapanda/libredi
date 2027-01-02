package dropfolder

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func quarantineWatcher(t *testing.T, deliver func(Received) error) (*Watcher, string, *[]string) {
	t.Helper()
	dir := t.TempDir()
	c := Config{Dir: dir, Pickup: PickupMarker}
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	var set []string
	return &Watcher{Config: c, Archive: &archive.Memory{}, Name: "test/erp-out",
		Quarantine: &quarantine.Policy{Store: &quarantine.Memory{}, MaxFailures: 3,
			Quarantined: func(k quarantine.Key, code, where string) { set = append(set, k.Name+" "+code) }},
		Deliver: func(_ context.Context, r Received) error { return deliver(r) }}, dir, &set
}

func drop(t *testing.T, dir, name string) {
	t.Helper()
	for _, n := range []string{name, name + ".ok"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("a;b\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// #275: a file the intake refuses for good goes to the error folder at once, where a person sees
// it; a file that fails every scan goes there after MaxFailures.
func TestDropFolderSetsAsideAFileRefusedOrFailingEveryScan(t *testing.T) {
	w, dir, set := quarantineWatcher(t, func(r Received) error {
		if r.Name == "refused.csv" {
			return retry.Permanent(errors.New("intake answered 413"))
		}
		return errors.New("unreadable") // a failure of this file
	})
	drop(t, dir, "refused.csv")
	drop(t, dir, "failing.csv")
	for scan := 1; scan <= 3; scan++ {
		if _, err := w.Scan(t.Context()); err == nil || retry.IsPermanent(err) {
			t.Fatalf("scan %d: %v", scan, err)
		}
		if scan == 1 {
			if _, err := os.Stat(filepath.Join(dir, "error", "refused.csv")); err != nil {
				t.Fatalf("the refused file is not in the error folder after the first scan: %v", err)
			}
		}
	}
	for _, name := range []string{"refused.csv", "failing.csv"} {
		if _, err := os.Stat(filepath.Join(dir, "error", name)); err != nil {
			t.Errorf("%s is not in the error folder: %v", name, err)
		}
	}
	if len(*set) != 2 {
		t.Fatalf("reported %v, want each file once", *set)
	}
}

// When the intake asks to wait, the scan stops at that file.
func TestDropFolderStopsWhenTheIntakeAsksToWait(t *testing.T) {
	var offered int
	w, dir, _ := quarantineWatcher(t, func(Received) error {
		offered++
		return retry.After(errors.New("intake answered 429"), time.Hour)
	})
	drop(t, dir, "a.csv")
	drop(t, dir, "b.csv")
	_, err := w.Scan(t.Context())
	if wait, ok := retry.AfterOf(err); !ok || wait != time.Hour || offered != 1 {
		t.Fatalf("scan: %v, %d offered; want one, and the wait", err, offered)
	}
}

// The archive unavailable is not the files' failure: the scan stops at the first file, and
// nothing is counted or moved however long it lasts.
func TestDropFolderCountsNothingWhileTheArchiveIsDown(t *testing.T) {
	w, dir, set := quarantineWatcher(t, func(Received) error { return nil })
	w.Archive = &downArchive{}
	drop(t, dir, "a.csv")
	drop(t, dir, "b.csv")
	for scan := 1; scan <= 5; scan++ {
		if _, err := w.Scan(t.Context()); !errors.Is(err, archive.ErrUnavailable) {
			t.Fatalf("scan %d: %v", scan, err)
		}
	}
	if len(*set) != 0 {
		t.Fatalf("set aside %v", *set)
	}
	if _, err := os.Stat(filepath.Join(dir, "error")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("an error folder was made: %v", err)
	}
}

type downArchive struct{ archive.Memory }

func (*downArchive) Put(context.Context, io.Reader) (archive.Ref, int64, error) {
	return "", 0, fmt.Errorf("%w: disk full", archive.ErrUnavailable)
}

// Polled tells a scan that went through the folder, and whether a file of it failed, from one that
// stopped on the way (#650).
func TestDropFolderSaysWhetherAScanWentThrough(t *testing.T) {
	for name, c := range map[string]struct {
		deliver func(Received) error
		want    string
	}{
		"every file taken":        {func(Received) error { return nil }, "clean"},
		"one file fails":          {func(r Received) error { return map[bool]error{true: errors.New("unreadable")}[r.Name == "a.csv"] }, "not clean"},
		"the intake asks to wait": {func(Received) error { return retry.After(errors.New("intake answered 429"), time.Hour) }, ""},
	} {
		t.Run(name, func(t *testing.T) {
			w, dir, _ := quarantineWatcher(t, c.deliver)
			drop(t, dir, "a.csv")
			drop(t, dir, "b.csv")
			got := ""
			w.Polled = func(clean bool) { got += map[bool]string{true: "clean", false: "not clean"}[clean] }
			_, _ = w.Scan(t.Context())
			if got != c.want {
				t.Fatalf("told %q, want %q", got, c.want)
			}
		})
	}
	w, dir, _ := quarantineWatcher(t, func(Received) error { return nil })
	w.Polled = func(bool) { t.Error("told of a folder that is gone") }
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Scan(t.Context()); err == nil {
		t.Fatal("no error")
	}
}

// Files the intake does not take for a reason it says is not theirs stop the scan, without being
// set aside (#648), but they do not hold the others back: each goes last at the next scans.
func TestDropFolderTriesTheFilesItStoppedAtLast(t *testing.T) {
	var delivered []string
	w, dir, set := quarantineWatcher(t, func(r Received) error {
		if r.Name == "a.csv" || r.Name == "b.csv" {
			return retry.Later(errors.New("intake answered 422"))
		}
		delivered = append(delivered, r.Name)
		return nil
	})
	for _, name := range []string{"a.csv", "b.csv", "c.csv", "d.csv"} {
		drop(t, dir, name)
	}
	for range 3 {
		if _, err := w.Scan(t.Context()); err == nil {
			t.Fatal("the files the intake does not take gave no error")
		}
	}
	if fmt.Sprint(delivered) != "[c.csv d.csv]" || len(*set) != 0 {
		t.Fatalf("delivered %v, set aside %v; want the two other files by the third scan", delivered, *set)
	}
	for _, name := range []string{"a.csv", "b.csv"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Errorf("%s is not in the folder any more: %v", name, err)
		}
	}
}

// A file that meets a bug of the connectors is a file that fails: the others are taken, and it goes
// to the error folder like any other that keeps failing.
func TestDropFolderTakesTheOtherFilesWhenOneMeetsABug(t *testing.T) {
	var taken []string
	w, dir, set := quarantineWatcher(t, func(r Received) error {
		if r.Name == "bad.csv" {
			panic("a bug")
		}
		taken = append(taken, r.Name)
		return nil
	})
	drop(t, dir, "bad.csv")
	drop(t, dir, "good.csv")
	for scan := 1; scan <= 3; scan++ {
		var bug *obs.PanicError
		if _, err := w.Scan(t.Context()); !errors.As(err, &bug) {
			t.Fatalf("scan %d: %v, want the bug as an error", scan, err)
		}
	}
	if len(taken) != 1 || taken[0] != "good.csv" || len(*set) != 1 {
		t.Errorf("took %v, set aside %v; want the good file once, and the bad one aside", taken, *set)
	}
}
