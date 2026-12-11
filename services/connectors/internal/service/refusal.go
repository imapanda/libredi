package service

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
)

// markRefusedFile marks with email.ErrRefused an intake's refusal of the file itself: over what its
// partner may send (413) or an object of another size (422). The mailbox poller then sends that
// mail to its error mailbox and goes on, instead of stopping on a permanent error (#477). Any
// other permanent refusal (a token refused, a role missing) is the endpoint's, and still stops it.
func markRefusedFile(err error) error {
	var status *intake.StatusError
	if errors.As(err, &status) &&
		(status.StatusCode == http.StatusRequestEntityTooLarge || status.StatusCode == http.StatusUnprocessableEntity) {
		return fmt.Errorf("%w: %w", email.ErrRefused, err)
	}
	return err
}
