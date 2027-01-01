package service

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Only a refusal of the file itself sends its mail to the error mailbox (#477); the others leave
// the mail for the next poll, and the permanence of each is kept. The logs say which (review).
func TestMarkRefusedFile(t *testing.T) {
	for _, c := range []struct {
		err     error
		refused bool
	}{
		{retry.Permanent(&intake.StatusError{StatusCode: 413}), true},
		{retry.Permanent(fmt.Errorf("record: %w", &intake.StatusError{StatusCode: 422})), true},
		{retry.Permanent(&intake.StatusError{StatusCode: 401}), false},
		{retry.Permanent(&intake.StatusError{StatusCode: 403}), false},
		{&intake.StatusError{StatusCode: 503}, false},
		{errors.New("connection refused"), false},
		{nil, false},
	} {
		got := markRefusedFile(c.err)
		if c.err == nil {
			if got != nil {
				t.Errorf("no error became %v", got)
			}
			continue
		}
		if errors.Is(got, email.ErrRefused) != c.refused {
			t.Errorf("%v: refused %v, want %v", c.err, !c.refused, c.refused)
		}
		if retry.IsPermanent(got) != retry.IsPermanent(c.err) || !errors.Is(got, c.err) {
			t.Errorf("%v: became %v", c.err, got)
		}
		if said := intakeFailure(c.err); strings.Contains(said, "stays for the next poll") == c.refused {
			t.Errorf("%v: the logs say %q", c.err, said)
		}
	}
}
