package as2

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"crypto/rand"
)

// Message is a file to send.
type Message struct {
	ContentType string // for example application/EDIFACT
	Filename    string
	Body        []byte
}

// Receipt is the outcome of a send: the partner's MDN, checked.
type Receipt struct {
	MessageID string
	MIC       string // computed by the sender
	MDN       MDN
}

// ErrMDN means the partner's MDN does not confirm the message: not signed by the
// partner, about another message, with another MIC, or reporting an error.
var ErrMDN = errors.New("as2: MDN does not confirm the message")

// Client sends AS2 messages and checks their synchronous MDN.
type Client struct {
	Self Station
	HTTP *http.Client // nil means a client with a 2 minute timeout
}

func newMessageID(station string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	host := strings.Map(func(r rune) rune {
		if r == ' ' || r == '<' || r == '>' || r == '@' {
			return '-'
		}
		return r
	}, station)
	return "<" + hex.EncodeToString(b) + "@" + host + ">"
}

// Build prepares the HTTP request body and headers of m for p: the content as a MIME
// entity, signed (multipart/signed, SHA-256), then encrypted for the partner
// (application/pkcs7-mime, AES-256-CBC). It returns the MIC the MDN must give back.
func (c *Client) Build(p Partner, m Message, messageID string) (body []byte, header http.Header, micValue string, err error) {
	ct := m.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	var ent bytes.Buffer
	ent.WriteString("Content-Type: " + ct + "\r\nContent-Transfer-Encoding: binary\r\n")
	if m.Filename != "" {
		ent.WriteString(`Content-Disposition: attachment; filename="` + strings.ReplaceAll(m.Filename, `"`, "") + `"` + "\r\n")
	}
	ent.WriteString("\r\n")
	ent.Write(m.Body)
	signed, _, err := signedMIME(ent.Bytes(), c.Self)
	if err != nil {
		return nil, nil, "", err
	}
	body, err = encrypt(signed, p.Cert)
	if err != nil {
		return nil, nil, "", err
	}
	header = http.Header{}
	header.Set("AS2-Version", "1.2")
	header.Set("AS2-From", quote(c.Self.ID))
	header.Set("AS2-To", quote(p.ID))
	header.Set("Message-ID", messageID)
	header.Set("Subject", "AS2 message")
	header.Set("Date", time.Now().UTC().Format(http.TimeFormat))
	header.Set("MIME-Version", "1.0")
	header.Set("Content-Type", "application/pkcs7-mime; smime-type=enveloped-data; name=smime.p7m")
	header.Set("Content-Transfer-Encoding", "binary")
	header.Set("Content-Disposition", "attachment; filename=smime.p7m")
	header.Set("Disposition-Notification-To", c.Self.ID)
	header.Set("Disposition-Notification-Options", "signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256")
	return body, header, mic(ent.Bytes()), nil
}

// Send posts m to p and checks the synchronous MDN: signed with the partner's pinned
// certificate, about this message, processed, and with the MIC the sender computed.
func (c *Client) Send(ctx context.Context, p Partner, m Message) (Receipt, error) {
	id := newMessageID(c.Self.ID)
	body, header, micValue, err := c.Build(p, m, id)
	if err != nil {
		return Receipt{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.URL, bytes.NewReader(body))
	if err != nil {
		return Receipt{}, err
	}
	req.Header = header
	client := c.HTTP
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Minute}
	}
	resp, err := client.Do(req)
	if err != nil {
		return Receipt{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return Receipt{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return Receipt{}, fmt.Errorf("as2: partner answered %d", resp.StatusCode)
	}
	rec := Receipt{MessageID: id, MIC: micValue}
	full := append([]byte("Content-Type: "+resp.Header.Get("Content-Type")+"\r\n\r\n"), raw...)
	e, err := splitEntity(full)
	if err != nil {
		return rec, err
	}
	signed, sig, err := signedParts(e)
	if err != nil {
		return rec, fmt.Errorf("%w: unsigned MDN: %w", ErrMDN, err)
	}
	if err := verifyDetached(signed, sig, p.Cert); err != nil {
		return rec, fmt.Errorf("%w: %w", ErrMDN, err)
	}
	if rec.MDN, err = parseMDN(signed); err != nil {
		return rec, err
	}
	switch {
	case rec.MDN.OriginalMessageID != id:
		return rec, fmt.Errorf("%w: it is about %s", ErrMDN, rec.MDN.OriginalMessageID)
	case !rec.MDN.Processed():
		return rec, fmt.Errorf("%w: %s", ErrMDN, rec.MDN.Disposition)
	case !sameMIC(rec.MDN.MIC, micValue):
		return rec, fmt.Errorf("%w: MIC %q, sent %q", ErrMDN, rec.MDN.MIC, micValue)
	}
	return rec, nil
}
