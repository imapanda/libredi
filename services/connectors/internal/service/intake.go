package service

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// newIntake is the client of the api's intake by reference, POST /messages/archived, shared
// by the pollers and the SFTP gateway hook (internal/intake).
func newIntake(c *IntakeConfig, getenv func(string) string) (*intake.Client, error) {
	token, err := c.Token.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	return intake.New(intake.Options{URL: c.URL, Token: string(token), Environment: c.Environment})
}

// receive records a file received at an endpoint as a message. The file is already in the
// shared archive, so only its reference travels. The idempotency key is the endpoint and the
// content, so a file received again (a poll that crashed before removing it) gives the same
// message. A refusal that retrying cannot change (422: the object is missing or of another
// size) is permanent.
func receive(ctx context.Context, in *intake.Client, endpoint, partner, remoteName string, ref archive.Ref, size int64) error {
	_, err := in.Record(ctx, intake.File{
		Ref: ref, Size: size, IdempotencyKey: "connectors:" + endpoint + ":" + string(ref),
		EndpointID: endpoint, RemoteName: remoteName, PartnerID: partner,
	})
	var refused *intake.StatusError
	if errors.As(err, &refused) && refused.Permanent() {
		// A refusal of this file (over what its partner may send, #398; an object of another
		// size) is the file's, and a poller leaves it in place; any other (a token refused, a
		// role missing) is the endpoint's, and stops its poller as before.
		if refused.StatusCode == http.StatusRequestEntityTooLarge || refused.StatusCode == http.StatusUnprocessableEntity {
			return retry.Permanent(fmt.Errorf("%w: %w", remote.ErrRefused, err))
		}
		return retry.Permanent(err)
	}
	return err
}
