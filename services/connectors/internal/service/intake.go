package service

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// intake hands received files to the api's message intake (POST /messages), which
// records a message for them. The idempotency key is the endpoint and the content, so a
// file received again (a poll that crashed before removing it) gives the same message.
type intake struct {
	url, token, environment string
	archive                 archive.Archive
	client                  *http.Client
}

func (in *intake) receive(ctx context.Context, endpoint, partner, fileName string, ref archive.Ref) error {
	r, err := in.archive.Get(ctx, ref)
	if err != nil {
		return err
	}
	body, err := io.ReadAll(r)
	_ = r.Close()
	if err != nil {
		return err
	}
	q := url.Values{"environment": {in.environment}, "fileName": {fileName}}
	if partner != "" {
		q.Set("partnerId", partner)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimSuffix(in.url, "/")+"/messages?"+q.Encode(), bytes.NewReader(body))
	if err != nil {
		return retry.Permanent(err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer "+in.token)
	req.Header.Set("Idempotency-Key", "connectors:"+endpoint+":"+string(ref))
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
		return retry.Permanent(err)
	}
	return err
}

func newIntake(c *IntakeConfig, getenv func(string) string, a archive.Archive) (*intake, error) {
	token, err := c.Token.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	return &intake{url: c.URL, token: string(token), environment: c.Environment, archive: a,
		client: &http.Client{Timeout: 60 * time.Second}}, nil
}
