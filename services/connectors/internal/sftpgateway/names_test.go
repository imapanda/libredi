package sftpgateway

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

func TestRecordable(t *testing.T) {
	cases := map[string]bool{
		"/in/orders.edi":            true,
		"/in/ORDERS_20261211.EDI":   true,
		"/in/despatch.csv":          true,
		"/in/no-extension":          true,
		"/in/report.partial.edi":    true, // "part" inside the name is not its end
		"/in/orders.tmp":            false,
		"/in/orders.edi.TMP":        false,
		"/in/orders.edi.filepart":   false, // WinSCP
		"/in/orders.edi.part":       false,
		"/in/.orders.edi":           false, // hidden: rsync, SFTPGo's own atomic uploads
		"/in/.processed/1-a.edi":    false, // the rule's own folder
		"/in/sub/orders.edi":        false,
		"/orders.edi":               false, // renamed out of in/, to the home folder
		"/out/orders.edi":           false,
		"/in/../orders.edi":         false,
		"/in//orders.edi":           false, // not as SFTPGo writes a path: its key would differ
		"/in/./orders.edi":          false,
		"/in/sub/../orders.edi":     false,
		"/in":                       false,
		"/in/":                      false, // the folder itself
		"/in/.":                     false,
		"/in/..":                    false,
		"":                          false,
		"/in/.part":                 false,
		"/in/orders.edi.tmp/x":      false,
		"/in/archive.tar.partition": true,
		"/in/orders.tmp ":           true, // a space after the suffix: not a temporary name
		"/in/a.fİlepart":            true, // only ASCII letters are folded: "İ" is not "i"
		"/in/A.FILEPART":            false,
	}
	for p, want := range cases {
		if got := Recordable(p); got != want {
			t.Errorf("Recordable(%q) = %v, want %v", p, got, want)
		}
	}
}

// A client that uploads "orders.tmp" and renames it to "orders.edi":
// the upload's hook call is refused (422), so the rule does not move the file away from under
// the client's rename, nothing is archived and nothing recorded; the rename's call, with the
// new name, is recorded.
func TestHookLeavesATemporaryNameForTheClientToRename(t *testing.T) {
	var received []Upload
	store := &archive.Memory{}
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store,
		Intake: intakeFunc(func(_ context.Context, u Upload) (string, error) {
			received = append(received, u)
			return "m-1", nil
		})}
	for _, p := range []string{"/in/orders.tmp", "/in/orders.edi.filepart", "/in/.orders.edi", "/in/.processed/1-orders.edi", "/orders.edi"} {
		b, ct := form(t, "retail", p, "UNB+UNOA:3+RETAIL'")
		if w := post(t, hook, "sftpgo", "hook-secret", b, ct); w.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: status %d, want 422", p, w.Code)
		}
	}
	if len(received) != 0 || store.Len() != 0 {
		t.Fatalf("the intake got %d files and the archive %d, want none", len(received), store.Len())
	}
	b, ct := form(t, "retail", "/in/orders.edi", "UNB+UNOA:3+RETAIL'")
	if w := post(t, hook, "sftpgo", "hook-secret", b, ct); w.Code != http.StatusOK {
		t.Fatalf("renamed file: status %d, want 200", w.Code)
	}
	if len(received) != 1 || received[0].Path != "/in/orders.edi" {
		t.Fatalf("the intake got %+v, want /in/orders.edi once", received)
	}
}

// The sweeper leaves a client's temporary names: the client renames the file once complete,
// and an upload it gave up on under such a name is not a whole file.
func TestSweepLeavesTemporaryNames(t *testing.T) {
	fake, in, s, _ := sweepSetup(t)
	old := now.Add(-time.Hour)
	fake.files["retail"]["/in/po-0102.edi.filepart"] = fakeFile{body: "UNB+UNOA:3+PART", modified: old}
	fake.files["retail"]["/in/po-0103.tmp"] = fakeFile{body: "UNB+UNOA:3+TMP", modified: old}
	if _, err := s.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, u := range in.received {
		if Temporary(u.FileName) {
			t.Errorf("the sweeper sent %s", u.FileName)
		}
	}
	left := fake.in("retail", "/in")
	for _, name := range []string{"po-0102.edi.filepart", "po-0103.tmp"} {
		found := false
		for _, l := range left {
			found = found || l == name
		}
		if !found {
			t.Errorf("%s was moved out of /in: %v", name, left)
		}
	}
}

// A client that gave up before its rename (#928): after a while, its file is set aside, so that its next
// upload under the same name is taken. Not before, however old the time it gave its file, nor a file it
// renamed meanwhile, nor an upload that runs.
func TestSweepSetsAsideAFileNeverRenamed(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	quiet(fake)
	at := now
	s.Now = func() time.Time { return at }
	old := now.Add(-3 * 24 * time.Hour) // WinSCP gives its file the time of the client's own
	files := fake.files["retail"]
	files["/in/orders.edi.filepart"] = fakeFile{body: "UNB+1'", modified: old}
	files["/in/renamed.tmp"] = fakeFile{body: "UNB+2'", modified: now}
	files["/in/.sftpgo-upload.cv7abcdefghijklmnopq.slow.edi"] = fakeFile{body: "UNB+", modified: old}
	sweep := func(after time.Duration, rejected int) {
		t.Helper()
		at = now.Add(after)
		if report, err := s.Sweep(t.Context()); err != nil || report.Rejected != rejected || report.Failed != 0 {
			t.Fatalf("after %v: %+v, %v, want %d set aside\n%s", after, report, err, rejected, logs)
		}
	}
	sweep(0, 0)
	delete(files, "/in/renamed.tmp") // and a new one of its name
	files["/in/renamed.tmp"] = fakeFile{body: "UNB+3'", modified: now.Add(20 * time.Minute)}
	sweep(neverRenamed-time.Second, 0)
	sweep(neverRenamed, 1)
	if got := fake.in("retail", RejectedDir); len(got) != 1 || !strings.HasSuffix(got[0], "-orders.edi.filepart") {
		t.Errorf("set aside: %v", got)
	}
	if left := fake.in("retail", InDir); slices.Contains(left, "orders.edi.filepart") || !slices.Contains(left, "renamed.tmp") || len(in.received) != 0 {
		t.Errorf("left %v, recorded %v", left, in.received)
	}
	if !strings.Contains(logs.String(), "never renamed it") {
		t.Errorf("the log does not say why:\n%s", logs)
	}
	sweep(2*neverRenamed, 1) // the other, seen later
	sweep(48*time.Hour, 0)
	if _, there := files["/in/.sftpgo-upload.cv7abcdefghijklmnopq.slow.edi"]; !there {
		t.Error("an upload that runs was moved")
	}
}

// The user and the path come once each, before the file, as SFTPGo sends them: a path sent
// again, or after the file, is refused, so that the file recorded is the one whose path was
// checked (Recordable) before it was archived.
func TestHookRefusesAUserOrAPathGivenAgainOrAfterTheFile(t *testing.T) {
	type field struct{ name, value string }
	body := func(fields ...field) (io.Reader, string) {
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		for _, f := range fields {
			if f.name == FieldFile {
				fw, err := w.CreateFormFile(FieldFile, "orders.edi")
				if err != nil {
					t.Fatal(err)
				}
				_, _ = io.WriteString(fw, f.value)
				continue
			}
			_ = w.WriteField(f.name, f.value)
		}
		_ = w.Close()
		return &buf, w.FormDataContentType()
	}
	user, file := field{FieldUser, "retail"}, field{FieldFile, "UNB+UNOA:3+RETAIL'"}
	cases := map[string][]field{
		"a temporary path after the file": {user, {FieldPath, "/in/orders.edi"}, file, {FieldPath, "/in/orders.tmp"}},
		"another user after the file":     {user, {FieldPath, "/in/orders.edi"}, file, {FieldUser, "globex"}},
		"the path given twice":            {user, {FieldPath, "/in/orders.edi"}, {FieldPath, "/in/orders.tmp"}, file},
		"the user given twice":            {user, user, {FieldPath, "/in/orders.edi"}, file},
		"the file before the path":        {user, file, {FieldPath, "/in/orders.edi"}},
	}
	for name, fields := range cases {
		var received []Upload
		hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: &archive.Memory{},
			Intake: intakeFunc(func(_ context.Context, u Upload) (string, error) {
				received = append(received, u)
				return "m-1", nil
			})}
		b, ct := body(fields...)
		if w := post(t, hook, "sftpgo", "hook-secret", b, ct); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", name, w.Code)
		}
		if len(received) != 0 {
			t.Errorf("%s: the intake got %+v, want nothing", name, received)
		}
	}
}

// A file left under a temporary name for more than a day is reported once, and not recorded:
// the client did not rename it, or its real name looks like a temporary one ("report.part").
func TestSweepReportsATemporaryNameLeftForADay(t *testing.T) {
	fake, in, s, logs := sweepSetup(t)
	fake.files["retail"]["/in/report.part"] = fakeFile{body: "UNB+UNOA:3+OLD", modified: now.Add(-25 * time.Hour)}
	fake.files["retail"]["/in/po-0104.edi.filepart"] = fakeFile{body: "UNB+UNOA:3+NEW", modified: now.Add(-time.Hour)}
	s.Log = slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})) // which names the file
	const reported = `"level":"WARN","msg":"a file has kept a temporary name`
	for range 2 {
		if _, err := s.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if n := strings.Count(logs.String(), reported); n != 1 {
		t.Fatalf("the stale temporary name was reported %d times over two sweeps, want once:\n%s", n, logs)
	}
	if !strings.Contains(logs.String(), `"file":"/in/report.part"`) || strings.Contains(logs.String(), "po-0104") {
		t.Errorf("the report names the wrong file:\n%s", logs)
	}
	for _, u := range in.received {
		if Temporary(u.FileName) {
			t.Errorf("the sweeper sent %s", u.FileName)
		}
	}
	// Renamed, then under a temporary name again: a new file, reported again.
	delete(fake.files["retail"], "/in/report.part")
	if _, err := s.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	fake.files["retail"]["/in/report.part"] = fakeFile{body: "UNB+UNOA:3+OLD2", modified: now.Add(-30 * time.Hour)}
	if _, err := s.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(logs.String(), reported); n != 2 {
		t.Errorf("a new stale file under the same name was reported %d times in all, want 2", n)
	}
}
