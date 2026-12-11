package service

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// The intake's refusal of a file (over what its partner may send, #398; an object of another
// size) is marked as the file's, so that a poller leaves it and goes on; any other permanent
// refusal (a token refused) stays the endpoint's, and stops the poller as before; a rate or a
// quota (429) is tried again later.
func TestReceiveTellsARefusalOfTheFileFromOneOfTheEndpoint(t *testing.T) {
	for _, c := range []struct {
		status             int
		permanent, refused bool
	}{
		{http.StatusRequestEntityTooLarge, true, true},
		{http.StatusUnprocessableEntity, true, true},
		{http.StatusUnauthorized, true, false},
		{http.StatusForbidden, true, false},
		{http.StatusTooManyRequests, false, false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(`{"type":"about:blank","title":"refused"}`))
		}))
		in, err := intake.New(intake.Options{URL: srv.URL, Token: "t", Environment: "test"})
		if err != nil {
			t.Fatal(err)
		}
		err = receive(t.Context(), in, "partner-sftp", "", "/in/a.edi", archive.Ref(strings.Repeat("a", 64)), 3)
		srv.Close()
		if err == nil {
			t.Fatalf("%d: receive() = nil, want the refusal", c.status)
		}
		if got := retry.IsPermanent(err); got != c.permanent {
			t.Errorf("%d: permanent = %v, want %v (%v)", c.status, got, c.permanent, err)
		}
		if got := errors.Is(err, remote.ErrRefused); got != c.refused {
			t.Errorf("%d: refusal of the file = %v, want %v (%v)", c.status, got, c.refused, err)
		}
	}
}
