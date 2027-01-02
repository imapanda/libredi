package sftpgateway

import (
	"bytes"
	"context"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// uploadOf streams a multipart upload of size bytes, as SFTPGo's action sends it, without
// holding it: the test's own allocations stay small too.
func uploadOf(t *testing.T, size int) (*http.Request, func()) {
	t.Helper()
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		_ = mw.WriteField(FieldUser, "retail")
		_ = mw.WriteField(FieldPath, "/in/big.edi")
		fw, err := mw.CreateFormFile(FieldFile, "big.edi")
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		chunk := bytes.Repeat([]byte("UNB+UNOA:3'"), 3000)
		for written := 0; written < size; {
			n := min(len(chunk), size-written)
			if _, err := fw.Write(chunk[:n]); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			written += n
		}
		_ = mw.Close()
		_ = pw.Close()
	}()
	r := httptest.NewRequest(http.MethodPost, "/hooks/sftpgo/upload", pr)
	r.Header.Set("Content-Type", mw.FormDataContentType())
	r.SetBasicAuth("sftpgo", "secret")
	return r, func() { _ = pr.Close() }
}

// An upload goes to the archive as it comes: handling one of 40 MiB allocates a few MiB, so a
// few uploads at once cannot run the connectors out of memory.
func TestHookStreamsAnUploadWithoutHoldingIt(t *testing.T) {
	const size = 40 << 20
	var got Upload
	h := &Hook{Archive: &archive.Filesystem{Root: t.TempDir()}, Username: "sftpgo", Password: []byte("secret"),
		Now:    func() time.Time { return now },
		Intake: intakeFunc(func(_ context.Context, u Upload) (string, error) { got = u; return "msg-1", nil })}
	r, done := uploadOf(t, size)
	defer done()
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	runtime.ReadMemStats(&after)
	if w.Code != http.StatusOK || got.Size != size || !got.Ref.Valid() {
		t.Fatalf("status %d, upload %+v", w.Code, got)
	}
	if got.IdempotencyKey != uploadKey("retail", "/in/big.edi", string(got.Ref), calledAt(now)) {
		t.Fatalf("key %q is not the one of the user, the path, the content and the time", got.IdempotencyKey)
	}
	if alloc := after.TotalAlloc - before.TotalAlloc; alloc > 8<<20 {
		t.Fatalf("handling a %d MiB upload allocated %d MiB: it is held, not streamed", size>>20, alloc>>20)
	}
}

// An upload over the limit is refused when it passes the limit, and leaves nothing in the
// archive: not the file, not a part of it.
func TestHookRefusesAnUploadOverTheLimitAsItComes(t *testing.T) {
	root := t.TempDir()
	h := &Hook{Archive: &archive.Filesystem{Root: root}, Username: "sftpgo", Password: []byte("secret"), MaxSize: 1 << 20,
		Intake: intakeFunc(func(context.Context, Upload) (string, error) {
			t.Error("an upload over the limit reached the intake")
			return "", nil
		})}
	r, done := uploadOf(t, 3<<20)
	defer done()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status %d, want 413", w.Code)
	}
	for _, pattern := range []string{"objects/*/*/*", "tmp/*"} {
		if left, _ := filepath.Glob(filepath.Join(root, pattern)); len(left) != 0 {
			t.Fatalf("left in the archive: %v", left)
		}
	}
}

// Uploads beyond MaxConcurrent wait for a slot, and give up when SFTPGo does.
func TestHookHandlesAtMostMaxConcurrentUploads(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{}, 2)
	h := &Hook{Archive: &archive.Filesystem{Root: t.TempDir()}, Username: "sftpgo", Password: []byte("secret"),
		MaxConcurrent: 1,
		Intake: intakeFunc(func(context.Context, Upload) (string, error) {
			entered <- struct{}{}
			<-release
			return "msg-1", nil
		})}
	first, done1 := uploadOf(t, 1024)
	defer done1()
	firstDone := make(chan int, 1)
	go func() {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, first)
		firstDone <- w.Code
	}()
	<-entered
	second, done2 := uploadOf(t, 1024)
	defer done2()
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, second.WithContext(ctx))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("the second upload got %d while the only slot was taken, want 503", w.Code)
	}
	select {
	case <-entered:
		t.Fatal("the second upload reached the intake while the first held the only slot")
	default:
	}
	close(release)
	if code := <-firstDone; code != http.StatusOK {
		t.Fatalf("the first upload got %d", code)
	}
}

// A file sent before the user and the path, or a field longer than a name, is refused before
// anything is archived.
func TestHookArchivesNothingForARequestItRefuses(t *testing.T) {
	root := t.TempDir()
	h := &Hook{Archive: &archive.Filesystem{Root: root}, Username: "sftpgo", Password: []byte("secret"),
		Intake: intakeFunc(func(context.Context, Upload) (string, error) { return "msg-1", nil })}
	for name, fields := range map[string][][2]string{
		"the file first":  {{FieldFile, "UNB'"}, {FieldUser, "retail"}, {FieldPath, "/in/a.edi"}},
		"two files":       {{FieldUser, "retail"}, {FieldPath, "/in/a.edi"}, {FieldFile, "UNB'"}, {FieldFile, "UNB'"}},
		"a path too long": {{FieldUser, "retail"}, {FieldPath, "/in/" + string(bytes.Repeat([]byte("a"), 5000))}, {FieldFile, "UNB'"}},
	} {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		for _, f := range fields {
			if f[0] == FieldFile {
				fw, _ := mw.CreateFormFile(FieldFile, "a.edi")
				_, _ = io.WriteString(fw, f[1])
			} else {
				_ = mw.WriteField(f[0], f[1])
			}
		}
		_ = mw.Close()
		r := httptest.NewRequest(http.MethodPost, "/hooks/sftpgo/upload", &body)
		r.Header.Set("Content-Type", mw.FormDataContentType())
		r.SetBasicAuth("sftpgo", "secret")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", name, w.Code)
		}
	}
	// "two files" archived the first before it met the second: that object only.
	objects, _ := filepath.Glob(filepath.Join(root, "objects", "*", "*", "*"))
	if len(objects) > 1 {
		t.Fatalf("archived %d objects for refused requests", len(objects))
	}
}
