package service

import (
	"fmt"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// markRefusedFile marks with email.ErrRefused an intake's refusal of the file itself, which
// intake.Classify made permanent. The mailbox poller then sends that mail to its error mailbox and
// goes on (#477); any other error leaves the mail in the mailbox for the next poll.
func markRefusedFile(err error) error {
	if retry.IsPermanent(err) {
		return fmt.Errorf("%w: %w", email.ErrRefused, err)
	}
	return err
}

// intakeFailure is what the logs say of a file the intake did not record: a file it refuses does
// not stay for the next poll (its poller sets it aside, or sends its mail to the error mailbox).
func intakeFailure(err error) string {
	if retry.IsPermanent(err) {
		return "the intake refused the file for good"
	}
	return "the intake did not record the file: it stays for the next poll"
}
