package email

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/mail"
	"strconv"
	"strings"
	"time"
	"unicode"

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
	if addressErr := CheckAddress(c.From); addressErr != nil {
		err = errors.Join(err, fmt.Errorf("smtp %s: from: %w", c.Host, addressErr))
	}
	if c.User != "" && c.Password.IsZero() && c.OAuth2 == nil {
		err = errors.Join(err, fmt.Errorf("smtp %s: user needs a password", c.Host))
	}
	return err
}

// CheckAddress reports whether an address, alone or after a name ("Orders <orders@partner.example>"),
// can go in the commands and the header of a mail. An address that needs quotes is refused: the
// commands would carry it without them, and what follows would be read as something else.
func CheckAddress(s string) error {
	a, err := mail.ParseAddress(s)
	if err != nil {
		return err
	}
	local, domain, ok := strings.Cut(a.Address, "@")
	if !ok || local == "" || domain == "" || len(a.Address) > 254 ||
		strings.ContainsFunc(a.Address, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) ||
		strings.ContainsAny(local, `"(),:;<>@[\]`) || strings.ContainsAny(domain, `"(),;<>@\`) {
		return errors.New("not a plain mail address")
	}
	return nil
}

var (
	// ErrUnconfirmed means the mail was sent to its end, and the server did not say whether it took
	// it: it may have. Sending it again could deliver it twice, so a person decides.
	ErrUnconfirmed = errors.New("the mail server did not say whether it took the mail")
	// ErrMailTooLarge means the mail is over the size the server says it takes.
	ErrMailTooLarge = errors.New("the mail is over the size the mail server takes")
	// ErrLogin means the server refused the user or the password, or offers no way to give them.
	ErrLogin = errors.New("the mail server refused the login")
)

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
	// Ending, when set, is called before the end of the mail is sent, which is when the server may
	// take it: with an error, the mail is given up, not sent, and not tried again by Send.
	Ending func(context.Context) error
	// Sending, when set, is told how long the tries may take in all, from now, once the size of the
	// mail is known.
	Sending func(context.Context, time.Duration)
}

// Sender submits mail to one SMTP server.
type Sender struct {
	Config   SMTPConfig
	Archive  archive.Archive
	Retry    retry.Policy // zero value means retry.Default
	password string
	tokens   *tokens       // instead of the password, with OAuth2
	answer   time.Duration // the wait for the answer to the end of a mail; finalAnswer when zero
}

const (
	// finalAnswer is how long the server may take to answer the end of a mail: it may scan it, or
	// hand it on, before it answers. RFC 5321, section 4.5.3.2.6, asks a client to wait 10 minutes,
	// as giving up earlier is how mails are sent twice.
	finalAnswer = 10 * time.Minute
	// sending bounds all the tries of a mail, but for that last wait, with one second more for each
	// slowest bytes of it: a large file to a slow server would be cut at the same place at every try.
	sending = 5 * time.Minute
	slowest = 100 << 10
)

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
	if c.OAuth2 != nil {
		var err error
		if s.tokens, err = newTokens(*c.OAuth2, getenv); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// Send writes the message to the server, and returns its Message-ID. The attachments go from the
// archive to the server as they are read, never held whole. What fails before the end of the mail
// is sent is tried again when it may pass: network errors and 4xx replies, not 5xx ones. So is a
// 4xx reply to the end of the mail. Without a reply to it, nothing is tried again: ErrUnconfirmed.
func (s *Sender) Send(ctx context.Context, m Mail) (string, error) {
	if len(m.To) == 0 {
		return "", errors.New("smtp: no recipient")
	}
	for _, to := range m.To {
		if err := CheckAddress(to); err != nil {
			return "", retry.Permanent(fmt.Errorf("smtp: recipient %q: %w", to, err))
		}
	}
	h, err := s.header(m)
	if err != nil {
		return "", err
	}
	id, _ := h.MessageID()
	// Written once to nowhere: its exact size, and a file missing or damaged in the archive, are
	// known before anything reaches the server.
	var size counter
	if err := s.write(ctx, &size, h, m); err != nil {
		return id, err
	}
	policy := s.Retry
	if policy == (retry.Policy{}) {
		policy = retry.Default
	}
	total := sending + time.Duration(size/slowest)*time.Second
	if m.Sending != nil {
		m.Sending(ctx, total+30*time.Second) // for this to end first, and say why
	}
	tries, cancel := context.WithTimeout(ctx, total)
	defer cancel()
	var ended error // for now, which is not a failure of the mail
	_, err = retry.Do(tries, policy, func(tries context.Context, _ int) error {
		err := s.submit(ctx, tries, m, h, int64(size))
		if errors.As(err, new(givenUp)) {
			ended = err
			return retry.Permanent(err)
		}
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) && smtpErr.Code >= 500 {
			return retry.Permanent(err)
		}
		return err
	})
	if ended != nil {
		err = ended
	}
	if err != nil {
		return id, fmt.Errorf("smtp %s: %w", s.Config.Host, err)
	}
	return id, nil
}

// givenUp is an error that Send does not try again, and its job may: that of Mail.Ending, or of a login
// with a token.
type givenUp struct{ err error }

func (g givenUp) Error() string { return g.err.Error() }
func (g givenUp) Unwrap() error { return g.err }

type counter int64

func (c *counter) Write(b []byte) (int, error) {
	*c += counter(len(b))
	return len(b), nil
}

// header is the header of the mail, the same at every try.
func (s *Sender) header(m Mail) (gomail.Header, error) {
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
	h.Set("Auto-Submitted", "auto-generated") // no automatic answers, please (RFC 3834)
	if m.MessageID != "" {
		h.SetMessageID(m.MessageID)
		return h, nil
	}
	return h, h.GenerateMessageID()
}

// write writes the whole mail, its attachments read from the archive as they go.
func (s *Sender) write(ctx context.Context, to io.Writer, h gomail.Header, m Mail) error {
	h = h.Copy() // the writers add to it
	if len(m.Attachments) == 0 {
		// Text only: one text/plain part, which every client shows as the body.
		h.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
		tw, err := gomail.CreateSingleInlineWriter(to, h)
		if err != nil {
			return err
		}
		_, err = io.WriteString(tw, m.Text)
		return errors.Join(err, tw.Close())
	}
	w, err := gomail.CreateWriter(to, h)
	if err != nil {
		return err
	}
	var text gomail.InlineHeader
	text.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
	tw, err := w.CreateSingleInline(text)
	if err != nil {
		return err
	}
	if _, err = io.WriteString(tw, m.Text); err != nil {
		return err
	}
	if err := tw.Close(); err != nil {
		return err
	}
	for _, a := range m.Attachments {
		if err := s.attach(ctx, w, a); err != nil {
			return err
		}
	}
	return w.Close()
}

func (s *Sender) attach(ctx context.Context, w *gomail.Writer, a Attachment) error {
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
		if errors.Is(err, archive.ErrNotFound) {
			err = retry.Permanent(err)
		}
		return err
	}
	defer func() { _ = src.Close() }()
	aw, err := w.CreateAttachment(ah)
	if err != nil {
		return err
	}
	if _, err := io.Copy(aw, src); err != nil {
		if errors.Is(err, archive.ErrCorrupted) {
			err = retry.Permanent(err)
		}
		return err
	}
	return aw.Close()
}

// submit sends the mail through one connection. tries bounds it up to the end of the mail; the
// wait for the answer to that end has its own bound, and only ctx, the job's, cuts it short.
func (s *Sender) submit(ctx, tries context.Context, m Mail, h gomail.Header, size int64) error {
	c := s.Config
	port := c.Port
	if port == 0 {
		port = map[string]int{"": 587, TLSStartTLS: 587, TLSImplicit: 465, TLSNone: 25}[c.TLS]
	}
	// Before the connection, which would wait for it.
	var token string
	fresh := true
	if s.tokens != nil {
		var err error
		if token, fresh, err = s.tokens.get(tries); errors.As(err, new(tokenRefused)) {
			return givenUp{fmt.Errorf("%w: %w", ErrLogin, err)}
		} else if err != nil {
			return err
		}
	}
	conn, err := dialIdle(tries, net.JoinHostPort(c.Host, strconv.Itoa(port)), c.timeout())
	if err != nil {
		return err
	}
	defer context.AfterFunc(ctx, func() { _ = conn.Close() })()
	untilTheEnd := context.AfterFunc(tries, func() { _ = conn.Close() })
	defer untilTheEnd()
	// What the server says is held whole, and one mail takes a few replies. The limit is around conn,
	// whose waits and failed writes are looked at below.
	client, err := s.connect(replies.Limit(conn, replies.Reply), token, fresh)
	if err != nil {
		_ = conn.Close()
		return err
	}
	defer func() { _ = client.Close() }()
	if most, ok := client.MaxMessageSize(); ok && most > 0 && size > int64(most) {
		return retry.Permanent(fmt.Errorf("%w: %d bytes, over %d", ErrMailTooLarge, size, most))
	}
	from, _ := mail.ParseAddress(c.From)
	to := addresses(m.To)
	international := !isASCII(append(to, from.Address)...)
	if ok, _ := client.Extension("SMTPUTF8"); international && !ok {
		return retry.Permanent(errors.New("the mail server takes no address outside ASCII (SMTPUTF8)"))
	}
	if err := client.Mail(from.Address, &smtp.MailOptions{Size: size, UTF8: international}); err != nil {
		return err
	}
	// Every recipient or none: one refused, and the mail goes to nobody.
	for _, address := range to {
		if err := client.Rcpt(address, nil); err != nil {
			return err
		}
	}
	data, err := client.Data()
	if err != nil {
		return err
	}
	// A mail that stops before its end is none: the server drops what it had of it when the
	// connection closes (RFC 5321, section 4.1.1.4).
	if err := s.write(tries, data, h, m); err != nil {
		return err
	}
	if m.Ending != nil {
		if err := m.Ending(tries); err != nil {
			return givenUp{err}
		}
	}
	if !untilTheEnd() {
		return tries.Err()
	}
	answer := s.answer
	if answer == 0 {
		answer = finalAnswer
	}
	conn.wait(answer)
	client.SubmissionTimeout = answer
	// In all, for a server that answers a byte at a time.
	defer time.AfterFunc(answer, func() { _ = conn.Close() }).Stop()
	if err := data.Close(); err != nil {
		var answered *smtp.SMTPError
		switch {
		case errors.As(err, &answered) && answered.Code >= 400 && answered.Code < 600:
			return err // the server did not take it
		case errors.As(err, &answered) && answered.Code >= 200 && answered.Code < 300:
			// It did, with another code than the usual 250 (RFC 5321, section 4.2.1).
		case conn.cut.Load():
			return err // the end did not leave
		default:
			return retry.Permanent(fmt.Errorf("%w: %w", ErrUnconfirmed, err))
		}
	}
	// The server took the mail. An error from now on (a connection reset or closed by it, a TLS
	// close error) must not send it again: QUIT is a courtesy.
	conn.wait(c.timeout())
	_ = client.Quit()
	return nil
}

// connect greets the server, starts TLS and logs in, as the configuration says: with the password, or a
// token, fresh when it was just made. No account is locked by a token refused, and a permission just given
// takes its time to be known: the delivery is tried again by its job, and not at once.
func (s *Sender) connect(conn net.Conn, token string, fresh bool) (*smtp.Client, error) {
	c := s.Config
	tlsConfig, err := c.tlsConfig()
	if err != nil {
		return nil, retry.Permanent(err)
	}
	var client *smtp.Client
	switch c.TLS {
	case TLSImplicit:
		client = smtp.NewClient(tls.Client(conn, tlsConfig))
	case TLSNone:
		client = smtp.NewClient(conn)
	default:
		if client, err = smtp.NewClientStartTLS(conn, tlsConfig); err != nil {
			return nil, err
		}
	}
	if c.User == "" {
		return client, nil
	}
	if ok, _ := client.Extension("AUTH"); !ok {
		// An extension is asked for through a greeting, which may have failed: that is the error.
		if err := client.Noop(); err != nil {
			return nil, err
		}
		return nil, retry.Permanent(fmt.Errorf("%w: it offers none", ErrLogin))
	}
	var login sasl.Client
	switch {
	case s.tokens != nil && !client.SupportsAuth(mechanismXOAUTH2):
		return nil, retry.Permanent(fmt.Errorf("%w: it takes no token (XOAUTH2)", ErrLogin))
	case s.tokens != nil:
		login = xoauth2{c.User, token}
	case client.SupportsAuth(sasl.Plain):
		login = sasl.NewPlainClient("", c.User, s.password)
	case client.SupportsAuth(sasl.Login): // all that some servers offer
		login = sasl.NewLoginClient(c.User, s.password)
	default:
		return nil, retry.Permanent(fmt.Errorf("%w: it takes neither PLAIN nor LOGIN", ErrLogin))
	}
	if err := client.Auth(login); err != nil {
		var refused *smtp.SMTPError
		// RFC 4954, section 6: the user or the password, or this way to give them.
		if errors.As(err, &refused) && (refused.Code == 535 || refused.Code == 534 || refused.Code == 538) {
			switch {
			case s.tokens == nil:
				return nil, fmt.Errorf("%w: %w", ErrLogin, err)
			case fresh:
				s.tokens.forget(token)
				return nil, givenUp{fmt.Errorf("%w: the token just made: %w", ErrLogin, err)}
			default:
				// A token can be taken back before its end: the next try has a new one.
				s.tokens.forget(token)
				return nil, fmt.Errorf("%w: a token it took before: %v", ErrLogin, err)
			}
		}
		return nil, err
	}
	return client, nil
}

func addresses(list []string) []string {
	out := make([]string, 0, len(list))
	for _, s := range list {
		a, _ := mail.ParseAddress(s)
		out = append(out, a.Address)
	}
	return out
}

func isASCII(list ...string) bool {
	for _, s := range list {
		if strings.ContainsFunc(s, func(r rune) bool { return r > unicode.MaxASCII }) {
			return false
		}
	}
	return true
}
