package sftpgateway

import (
	"context"
	"errors"
	"fmt"
	"mime"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func mimeParams(contentType string) (string, map[string]string, error) {
	return mime.ParseMediaType(contentType)
}

// DefaultEndpoint is the api endpoint of the uploads of an SFTPGo user the gateway maps to none.
const DefaultEndpoint = "sftp-gateway"

// APIIntake is the Intake of the api service: POST /messages/archived, the intake by
// reference, through the client the pollers of the service share (internal/intake). The file
// is already in the shared archive; only its reference and size travel, and the api checks
// them (ADR 10, section 4).
type APIIntake struct {
	Client *intake.Client
	// Endpoints maps an SFTPGo user name to the api endpoint its uploads are recorded through
	// (#546). The api takes the direction and the partner of a file from its endpoint. Once it
	// names a user, a user it does not name is refused (its files stay in its in folder): taken through
	// DefaultEndpoint, a forgotten ERP user's file would be a partner's. Without it, every user
	// goes through DefaultEndpoint, as before.
	Endpoints map[string]string
	// Partners maps an SFTPGo user name to a partner id. A user absent from the map is sent
	// without partnerId; the api decides what an unknown partner means, and refuses a partner
	// other than its endpoint's.
	Partners map[string]string
	// Environment gives the environment of a user's uploads (#437); nil, or an empty
	// answer, records them in the client's.
	Environment func(user string) string
}

// Receive implements Intake.
func (a *APIIntake) Receive(ctx context.Context, u Upload) (string, error) {
	file, err := a.file(u)
	if err != nil {
		return "", err
	}
	recorded, err := a.Client.Record(ctx, file)
	if err != nil {
		return "", classify(err)
	}
	return recorded.MessageID, nil
}

// ErrNotSaid is an answer of the api that does not say whether it has a file.
var ErrNotSaid = errors.New("sftpgateway: the api does not say whether it has the file already")

// Recorded implements SweepIntake.
func (a *APIIntake) Recorded(ctx context.Context, u Upload, since time.Time) (string, error) {
	file, err := a.file(u)
	if err != nil {
		return "", err
	}
	id, err := a.Client.Find(ctx, file, since)
	var refused *intake.StatusError
	switch {
	case errors.As(err, &refused) && refused.RefusesTheCaller():
		return "", fmt.Errorf("%w: %w", ErrNotSaid, err) // this request, not the next one
	case err != nil:
		return "", classify(err)
	}
	return id, nil
}

// file is the upload as the api's intake takes it.
func (a *APIIntake) file(u Upload) (intake.File, error) {
	endpoint := DefaultEndpoint
	if len(a.Endpoints) > 0 {
		name := a.Endpoints[u.User]
		if name == "" {
			return intake.File{}, fmt.Errorf("%w: %q", ErrUnnamedUser, u.User)
		}
		endpoint = name
	}
	file := intake.File{
		Ref: u.Ref, Size: u.Size, IdempotencyKey: u.IdempotencyKey,
		EndpointID: endpoint, RemoteName: u.User + ":" + u.Path,
	}
	if partner, ok := a.Partners[u.User]; ok {
		file.PartnerID = partner
	}
	if a.Environment != nil {
		file.Environment = a.Environment(u.User)
	}
	return file, nil
}

// classify says what an error of the api means for the upload: ErrRejected when it refuses the file
// itself. Otherwise the hook answers 503 and the file stays in the in folder, where the sweeper
// stops at it until the intake takes it.
func classify(err error) error {
	err = intake.Classify(err)
	if retry.IsPermanent(err) {
		return fmt.Errorf("%w: %w", ErrRejected, err)
	}
	return err
}
