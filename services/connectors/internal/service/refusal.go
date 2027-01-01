package service

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
)

// refusesTheFile tells an intake's refusal of the file itself: over what its partner may send
// (413) or an object of another size (422). Any other refusal (a token refused, a role missing) is
// the endpoint's, and the file stays where it is until the endpoint is fixed.
func refusesTheFile(err error) bool {
	var status *intake.StatusError
	return errors.As(err, &status) &&
		(status.StatusCode == http.StatusRequestEntityTooLarge || status.StatusCode == http.StatusUnprocessableEntity)
}

// markRefusedFile marks with email.ErrRefused an intake's refusal of the file itself
// (refusesTheFile). The mailbox poller then sends that mail to its error mailbox and goes on
// (#477); any other error leaves the mail in the mailbox for the next poll.
func markRefusedFile(err error) error {
	if refusesTheFile(err) {
		return fmt.Errorf("%w: %w", email.ErrRefused, err)
	}
	return err
}

// intakeFailure is what the logs say of a file the intake did not record: a file it refuses does
// not stay for the next poll (its poller sets it aside, or sends its mail to the error mailbox).
func intakeFailure(err error) string {
	if refusesTheFile(err) {
		return "the intake refused the file for good"
	}
	return "the intake did not record the file: it stays for the next poll"
}
