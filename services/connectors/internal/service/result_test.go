package service

import (
	"fmt"
	"strings"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// A bug is told as such, without its text. One past the point of no return of a mail is told as a mail
// that may have been sent, so that nobody sends it again without asking.
func TestTheResultOfADeliveryThatMeetsABug(t *testing.T) {
	bug := &obs.PanicError{Value: "ORDER 4711"}
	for want, err := range map[string]error{
		"WORKER_STOPPED": bug,
		"UNCONFIRMED":    retry.Permanent(fmt.Errorf("%w: %w", jobs.ErrInterrupted, bug)),
	} {
		if got := classify(err); got.Code != want || strings.Contains(got.Message, "4711") {
			t.Errorf("%+v, want the code %s, and nothing of the bug", got, want)
		}
	}
}
