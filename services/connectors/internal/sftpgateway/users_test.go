package sftpgateway

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// Two partners that upload the same bytes under the same name send two files (#786): with one
// key for both, the second would be answered as recorded, moved to .processed, and never become a
// message.
func TestTheSameUploadOfTwoUsersIsTwoMessages(t *testing.T) {
	store := &archive.Memory{}
	api := &fakeAPI{archive: store, byKey: map[string]string{}}
	srv := httptest.NewServer(api)
	defer srv.Close()
	hook := &Hook{Username: "sftpgo", Password: []byte("hook-secret"), Archive: store,
		Intake: &APIIntake{Client: newIntakeClient(t, srv.URL, "test-token"), Partners: map[string]string{"acme": "p-1", "globex": "p-2"}}}
	for _, user := range []string{"acme", "globex"} {
		body, contentType := form(t, user, "/in/orders.edi", "UNH+1+ORDERS'")
		if w := post(t, hook, "sftpgo", "hook-secret", body, contentType); w.Code != http.StatusOK {
			t.Fatalf("%s: status %d: %s", user, w.Code, w.Body)
		}
	}
	if len(api.byKey) != 2 {
		t.Fatalf("%d messages recorded, want one for each user", len(api.byKey))
	}
}
