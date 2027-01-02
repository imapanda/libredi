package email

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/mail"
	"strconv"
	"time"

	gomail "github.com/emersion/go-message/mail"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// SMTPConfig describes the server outgoing mail is submitted to.
type SMTPConfig struct {
	Server
	From string `json:"from"` // sender address
}

// Validate checks the configuration without reading the password.
func (c SMTPConfig) Validate() error {
	err := c.validate("smtp", false)
	if _, parseErr := mail.ParseAddress(c.From); parseErr != nil {
		err = errors.Join(err, fmt.Errorf("smtp %s: from: %w", c.Host, parseErr))
	}
	if c.User != "" && c.Password.IsZero() {
		err = errors.Join(err, fmt.Errorf("smtp %s: user needs a password", c.Host))
	}
	return err
}

// Attachment is an archived file to attach.
type Attachment struct {
	Filename    string
	ContentType string // application/octet-stream when empty
	Ref         archive.Ref
}

// Mail is one message to send.
type Mail struct {
	To          []string
	Subject     string
	Text        string
	Attachments []Attachment
	// MessageID identifies the message; a retry of the same delivery should reuse it so
	// the receiver can drop duplicates. Generated when empty.
	MessageID string
}

// Sender submits mail to one SMTP server.
type Sender struct {
	Config   SMTPConfig
	Archive  archive.Archive
	Retry    retry.Policy // zero value means retry.Default
	password string
}

// NewSender validates the configuration and reads the password once.
func NewSender(c SMTPConfig, getenv func(string) string, a archive.Archive) (*Sender, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	s := &Sender{Config: c, Archive: a}
	if !c.Password.IsZero() {
		pw, err := c.Password.Resolve(getenv)
		if err != nil {
			return nil, err
		}
		s.password = string(pw)
	}
	return s, nil
}

// Send builds the message and submits it, retrying network errors and 4xx replies.
// It returns the Message-ID.
func (s *Sender) Send(ctx context.Context, m Mail) (string, error) {
	if len(m.To) == 0 {
		return "", errors.New("smtp: no recipient")
	}
	for _, to := range m.To {
		if _, err := mail.ParseAddress(to); err != nil {
			return "", fmt.Errorf("smtp: recipient %q: %w", to, err)
		}
	}
	msg, id, err := s.build(ctx, m)
	if err != nil {
		return "", err
	}
	policy := s.Retry
	if policy == (retry.Policy{}) {
		policy = retry.Default
	}
	_, err = retry.Do(ctx, policy, func(ctx context.Context, _ int) error {
		err := s.submit(ctx, m.To, msg)
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) && smtpErr.Code >= 500 {
			return retry.Permanent(err)
		}
		return err
	})
	if err != nil {
		return id, fmt.Errorf("smtp %s: %w", s.Config.Host, err)
	}
	return id, nil
}

func (s *Sender) build(ctx context.Context, m Mail) ([]byte, string, error) {
	var h gomail.Header
	from, _ := mail.ParseAddress(s.Config.From)
	h.SetAddressList("From", []*gomail.Address{{Name: from.Name, Address: from.Address}})
	to := make([]*gomail.Address, 0, len(m.To))
	for _, addr := range m.To {
		a, _ := mail.ParseAddress(addr)
		to = append(to, &gomail.Address{Name: a.Name, Address: a.Address})
	}
	h.SetAddressList("To", to)
	h.SetSubject(m.Subject)
	h.SetDate(time.Now())
	if m.MessageID != "" {
		h.SetMessageID(m.MessageID)
	} else if err := h.GenerateMessageID(); err != nil {
		return nil, "", err
	}
	id, _ := h.MessageID()

	var buf bytes.Buffer
	if len(m.Attachments) == 0 {
		// Text only: one text/plain part, which every client shows as the body.
		h.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
		tw, err := gomail.CreateSingleInlineWriter(&buf, h)
		if err != nil {
			return nil, "", err
		}
		_, _ = io.WriteString(tw, m.Text)
		if err := tw.Close(); err != nil {
			return nil, "", err
		}
		return buf.Bytes(), id, nil
	}
	w, err := gomail.CreateWriter(&buf, h)
	if err != nil {
		return nil, "", err
	}
	var text gomail.InlineHeader
	text.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
	tw, err := w.CreateSingleInline(text)
	if err != nil {
		return nil, "", err
	}
	_, _ = io.WriteString(tw, m.Text)
	if err := tw.Close(); err != nil {
		return nil, "", err
	}
	for _, a := range m.Attachments {
		var ah gomail.AttachmentHeader
		// The type and its parameters apart: given whole ("text/csv; charset=utf-8"), the
		// header would be written empty.
		mediaType, params, err := mime.ParseMediaType(a.ContentType)
		if err != nil {
			mediaType, params = "application/octet-stream", nil
		}
		ah.SetContentType(mediaType, params)
		ah.SetFilename(a.Filename)
		src, err := s.Archive.Get(ctx, a.Ref)
		if err != nil {
			return nil, "", err
		}
		aw, err := w.CreateAttachment(ah)
		if err == nil {
			_, err = io.Copy(aw, src)
			err = errors.Join(err, aw.Close())
		}
		_ = src.Close()
		if err != nil {
			return nil, "", err
		}
	}
	if err := w.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), id, nil
}

// loginRefused is an error of the login itself, its text unchanged: errors.Is(err, ErrLogin) tells
// it from a server that refuses the session before or after it.
type loginRefused struct{ error }

func (e loginRefused) Unwrap() error      { return e.error }
func (loginRefused) Is(target error) bool { return target == ErrLogin }

// ErrLogin marks a submission server that does not take the credentials, or any credentials.
var ErrLogin = errors.New("smtp: the login was refused")

// connect opens a session as a submission needs it: TLS as configured, and logged in when the
// endpoint has a user. release ends it, and with ctx so does the connection under it.
func (s *Sender) connect(ctx context.Context) (client *smtp.Client, release func(), err error) {
	c := s.Config
	port := c.Port
	if port == 0 {
		port = map[string]int{"": 587, TLSStartTLS: 587, TLSImplicit: 465, TLSNone: 25}[c.TLS]
	}
	conn, err := dialIdle(ctx, net.JoinHostPort(c.Host, strconv.Itoa(port)), c.timeout())
	if err != nil {
		return nil, nil, err
	}
	conn = replies.Limit(conn, replies.Reply) // one mail: a few replies
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	release = func() { stop(); _ = conn.Close() }
	tlsConfig, err := c.tlsConfig()
	if err != nil {
		release()
		return nil, nil, retry.Permanent(err)
	}
	switch c.TLS {
	case TLSImplicit:
		client = smtp.NewClient(tls.Client(conn, tlsConfig))
	case TLSNone:
		client = smtp.NewClient(conn)
	default:
		if client, err = smtp.NewClientStartTLS(conn, tlsConfig); err != nil {
			release()
			return nil, nil, err
		}
	}
	release = func() { stop(); _ = client.Close() }
	if c.User != "" {
		// The greeting and the TLS handshake run on the first command: apart from the login, so that a
		// server that refuses the session is not taken for one that refuses the password.
		if err := client.Hello("localhost"); err != nil {
			release()
			return nil, nil, err
		}
		if err := client.Auth(sasl.NewPlainClient("", c.User, s.password)); err != nil {
			release()
			return nil, nil, loginRefused{err}
		}
	}
	return client, release, nil
}

// Check opens a session as Send does, TLS and login included, and leaves without sending a mail.
func (s *Sender) Check(ctx context.Context) error {
	client, release, err := s.connect(ctx)
	if err != nil {
		return err
	}
	defer release()
	// Without a login, nothing was asked of the server yet: the greeting and the TLS handshake
	// run on the first command.
	if err := client.Noop(); err != nil {
		return err
	}
	_ = client.Quit()
	return nil
}

func (s *Sender) submit(ctx context.Context, to []string, msg []byte) error {
	client, release, err := s.connect(ctx)
	if err != nil {
		return err
	}
	defer release()
	from, _ := mail.ParseAddress(s.Config.From)
	if err := client.SendMail(from.Address, addresses(to), bytes.NewReader(msg)); err != nil {
		return err
	}
	// The server accepted the mail when it answered the end of DATA. An error from now on (a
	// connection reset or closed by the relay, a TLS close error) must not send it again: QUIT
	// is a courtesy.
	_ = client.Quit()
	return nil
}

func addresses(list []string) []string {
	out := make([]string, 0, len(list))
	for _, s := range list {
		a, _ := mail.ParseAddress(s)
		out = append(out, a.Address)
	}
	return out
}
