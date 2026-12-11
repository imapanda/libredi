package service

import (
	"context"
	"errors"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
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

// receive records a file received at an endpoint as a message, in the endpoint's environment.
// The file is already in the shared archive, so only its reference travels. The idempotency
// key is the endpoint and the content, so a file received again (a poll that crashed before
// removing it) gives the same message. The api keeps idempotency keys per environment (the
// unique index of api.messages is on environment_id and idempotency_key): the same bytes at
// endpoints of one name in both environments give a message in each. A refusal that retrying cannot change (422: the object is missing or of another
// size) is permanent.
func receive(ctx context.Context, in *intake.Client, environment, endpoint, partner, remoteName string, ref archive.Ref, size int64) error {
	_, err := in.Record(ctx, intake.File{
		Ref: ref, Size: size, IdempotencyKey: "connectors:" + endpoint + ":" + string(ref),
		EndpointID: endpoint, RemoteName: remoteName, PartnerID: partner, Environment: environment,
	})
	var refused *intake.StatusError
	if errors.As(err, &refused) && refused.Permanent() {
		return retry.Permanent(err)
	}
	return err
}
