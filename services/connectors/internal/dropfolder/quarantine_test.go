package dropfolder

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"testing/synctest"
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

// A file in the error folder is released as the docs say: moved back, as it was (#907).
func TestAFileMovedBackFromTheErrorFolderIsTaken(t *testing.T) {
	limit := true
	w, dir, set := quarantineWatcher(t, func(Received) error {
		if limit {
			return retry.Permanent(errors.New("intake answered 413"))
		}
		return nil
	})
	drop(t, dir, "orders.csv")
	if _, err := w.Scan(t.Context()); err == nil || len(*set) != 1 {
		t.Fatalf("set aside %v, %v", *set, err)
	}
	limit = false
	if err := os.Rename(filepath.Join(dir, "error", "orders.csv"), filepath.Join(dir, "orders.csv")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "orders.csv.ok"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := w.Scan(t.Context()); err != nil || len(got) != 1 {
		t.Fatalf("took %v, %v; want the file moved back", got, err)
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

// A network share that goes away for a while is not the files' failure: none is set aside, and they
// are taken once it is back.
func TestDropFolderCountsNothingWhileTheShareIsDown(t *testing.T) {
	down := true
	w, dir, set := quarantineWatcher(t, func(Received) error {
		if down {
			return fmt.Errorf("read: %w", &os.PathError{Op: "read", Path: "a.csv", Err: syscall.EIO})
		}
		return nil
	})
	drop(t, dir, "a.csv")
	for range 6 { // more than MaxFailures
		if _, err := w.Scan(t.Context()); err == nil {
			t.Fatal("no error while the share is down")
		}
	}
	down = false
	if got, err := w.Scan(t.Context()); err != nil || len(got) != 1 || len(*set) != 0 {
		t.Fatalf("once it is back: took %d, %v, set aside %v", len(got), err, *set)
	}
}

// #879: a program that appends to one file all day, and never closes it, is told of once.
func TestAFileThatIsNeverFinishedIsToldOf(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w, dir, _ := quarantineWatcher(t, func(Received) error { return nil })
		w.Config = Config{Dir: dir} // no marker: a file is taken once two scans agree on it
		if err := w.Config.Validate(); err != nil {
			t.Fatal(err)
		}
		var told []string
		count := -1
		w.Changing = func(name string, files int) {
			if count = files; name != "" {
				told = append(told, name)
			}
		}
		line := "x"
		for range 20 {
			if err := os.WriteFile(filepath.Join(dir, "log.csv"), []byte(line), 0o600); err != nil {
				t.Fatal(err)
			}
			line += "x"
			if got, err := w.Scan(t.Context()); err != nil || len(got) != 0 {
				t.Fatalf("took %v, %v", got, err)
			}
			time.Sleep(5 * time.Minute)
		}
		if !slices.Equal(told, []string{"log.csv"}) || count != 1 {
			t.Errorf("told of %v, %d files; want log.csv once, and one file", told, count)
		}
		if got, err := w.Scan(t.Context()); err != nil || len(got) != 1 || count != 0 {
			t.Errorf("once it is finished: %v, %v, %d files", got, err, count)
		}
	})
}

// So is one behind the files that the intake does not take for now: each scan stops before it.
func TestAFileBehindOthersThatIsNeverFinishedIsToldOf(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w, dir, _ := quarantineWatcher(t, func(Received) error { return retry.After(errors.New("429"), time.Minute) })
		w.Config = Config{Dir: dir}
		if err := w.Config.Validate(); err != nil {
			t.Fatal(err)
		}
		for i := range 30 {
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("a%02d.csv", i)), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		var told []string
		w.Changing = func(name string, _ int) {
			if name != "" {
				told = append(told, name)
			}
		}
		line := "x"
		for range 20 {
			line += "x"
			if err := os.WriteFile(filepath.Join(dir, "log.csv"), []byte(line), 0o600); err != nil {
				t.Fatal(err)
			}
			if got, _ := w.Scan(t.Context()); len(got) != 0 {
				t.Fatalf("took %v", got)
			}
			time.Sleep(5 * time.Minute)
		}
		if !slices.Equal(told, []string{"log.csv"}) {
			t.Errorf("told of %v, want log.csv once", told)
		}
	})
}
