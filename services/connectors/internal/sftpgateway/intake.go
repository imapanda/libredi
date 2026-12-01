package sftpgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"
)

func mimeParams(contentType string) (string, map[string]string, error) {
	return mime.ParseMediaType(contentType)
}

// APIIntake is the Intake of the api service: POST /messages/archived, the intake by
// reference (contracts/openapi/api.yaml, ArchivedFile). The file is already in the shared
// archive; only its reference and size travel, and the api checks them (ADR 10, section 4).
type APIIntake struct {
	BaseURL     string // the api, for example "http://api:8080"
	Token       string // API token of an operator, sent as a bearer token
	Environment string // environment key the messages belong to
	// Partners maps an SFTPGo user name to a partner id. A user absent from the map is sent
	// without partnerId; the api decides what an unknown partner means.
	Partners map[string]string
	Client   *http.Client     // nil means a client with a 60 s timeout
	Now      func() time.Time // nil means time.Now
}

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

// Receive implements Intake.
func (a *APIIntake) Receive(ctx context.Context, u Upload) (string, error) {
	now := a.Now
	if now == nil {
		now = time.Now
	}
	body, err := json.Marshal(archivedFile{
		Environment: a.Environment, ArchiveSha256: string(u.Ref), Size: u.Size,
		ReceivedAt: now().UTC().Format(time.RFC3339Nano), IdempotencyKey: u.IdempotencyKey,
		EndpointID: "sftp-gateway", PartnerID: a.Partners[u.User], RemoteName: u.User + ":" + u.Path,
	})
	if err != nil {
		return "", fmt.Errorf("%w: %w", ErrRejected, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(a.BaseURL, "/")+"/messages/archived", bytes.NewReader(body))
	if err != nil {
		return "", fmt.Errorf("%w: %w", ErrRejected, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.Token)
	client := a.Client
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	answer, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	switch {
	case resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated:
		var m struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(answer, &m); err != nil || m.ID == "" {
			return "", errors.New("intake: answer without a message id")
		}
		return m.ID, nil
	case resp.StatusCode >= 400 && resp.StatusCode < 500 &&
		resp.StatusCode != http.StatusRequestTimeout && resp.StatusCode != http.StatusTooManyRequests:
		return "", fmt.Errorf("%w: intake answered %d", ErrRejected, resp.StatusCode)
	default:
		return "", fmt.Errorf("intake answered %d", resp.StatusCode)
	}
}
