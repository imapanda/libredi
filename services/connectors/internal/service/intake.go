package service

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// intake records received files as messages through the api's intake by reference,
// POST /messages/archived: the file is already in the shared archive, so only its
// reference travels (ADR 10, section 4). The api checks that the object exists with this
// size. The idempotency key is the endpoint and the content, so a file received again (a
// poll that crashed before removing it) gives the same message.
type intake struct {
	url, token, environment string
	client                  *http.Client
	now                     func() time.Time
}

// archivedFile is the ArchivedFile schema of contracts/openapi/api.yaml.
type archivedFile struct {
	Environment    string `json:"environment"`
	ArchiveSha256  string `json:"archiveSha256"`
	Size           int64  `json:"size"`
	ReceivedAt     string `json:"receivedAt"`
	IdempotencyKey string `json:"idempotencyKey"`
	EndpointID     string `json:"endpointId,omitempty"`
	PartnerID      string `json:"partnerId,omitempty"`
	RemoteName     string `json:"remoteName,omitempty"`
}

func (in *intake) receive(ctx context.Context, endpoint, partner, remoteName string, ref archive.Ref, size int64) error {
	body, err := json.Marshal(archivedFile{
		Environment: in.environment, ArchiveSha256: string(ref), Size: size,
		ReceivedAt: in.now().UTC().Format(time.RFC3339Nano), IdempotencyKey: "connectors:" + endpoint + ":" + string(ref),
		EndpointID: endpoint, PartnerID: partner, RemoteName: remoteName,
	})
	if err != nil {
		return retry.Permanent(err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(in.url, "/")+"/messages/archived", bytes.NewReader(body))
	if err != nil {
		return retry.Permanent(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+in.token)
	resp, err := in.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	answer, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated {
		var m struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(answer, &m) != nil || m.ID == "" {
			return fmt.Errorf("intake: answer without a message id")
		}
		return nil
	}
	err = fmt.Errorf("intake answered %d", resp.StatusCode)
	if resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusRequestTimeout && resp.StatusCode != http.StatusTooManyRequests {
		return retry.Permanent(err) // 422: the object is missing or of another size
	}
	return err
}

func newIntake(c *IntakeConfig, getenv func(string) string) (*intake, error) {
	token, err := c.Token.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	return &intake{url: c.URL, token: string(token), environment: c.Environment,
		client: &http.Client{Timeout: 60 * time.Second}, now: time.Now}, nil
}
