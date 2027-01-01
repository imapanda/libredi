package sftpgateway

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// Two partners that upload the same bytes under the same name at the same moment (a clock for both,
// so that nothing but the user tells them apart) send two files (#786): with one key for both, the second would be answered as recorded, moved to .processed, and never become a
// message.
func TestTheSameUploadOfTwoUsersIsTwoMessages(t *testing.T) {
	store := &archive.Memory{}
	api := &fakeAPI{archive: store, byKey: map[string]string{}}
	srv := httptest.NewServer(api)
	defer srv.Close()
	at := time.Date(2030, 10, 15, 8, 30, 0, 0, time.UTC)
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store, Now: func() time.Time { return at },
		Intake: &APIIntake{Client: newIntakeClient(t, srv.URL, "test-token"), Partners: map[string]string{"acme": "p-1", "globex": "p-2"}}}
	for _, user := range []string{"acme", "globex", "acme"} { // the last is the first again
		body, contentType := form(t, user, "/in/orders.edi", "UNH+1+ORDERS'")
		if w := post(t, hook, "sftpgo", "hook-secret", body, contentType); w.Code != http.StatusOK {
			t.Fatalf("%s: status %d: %s", user, w.Code, w.Body)
		}
	}
	if len(api.byKey) != 2 {
		t.Fatalf("%d messages recorded, want one for each of the two users", len(api.byKey))
	}
}
