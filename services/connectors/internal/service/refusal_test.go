package service

import (
	"errors"
	"fmt"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Only a refusal of the file itself lets the mailbox poller go on (#477); the others keep
// stopping it, and the permanence of each is kept.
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
	}
}
