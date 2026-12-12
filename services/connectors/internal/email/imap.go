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
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// IMAPConfig describes a mailbox to poll.
type IMAPConfig struct {
	Server
	Mailbox string `json:"mailbox,omitempty"` // INBOX when empty
	// AllowedSenders lists the addresses ("orders@partner.example") or domains
	// ("@partner.example") whose attachments are accepted. It is required: a mailbox is
	// open to the world.
	//
	// The From header is written by the sender and can be forged: the allow-list alone
	// only stops mistakes, not an attacker. RequireAuthentication makes the receiving
	// server's own DKIM or DMARC verdict vouch for the From domain.
	AllowedSenders []string `json:"allowedSenders"`
	// RequireAuthentication is "dmarc" (the default, when empty) or "dkim": a message is
	// accepted only with an Authentication-Results header from AuthServID that has
	// dmarc=pass for the From domain, or dkim=pass aligned with it. "none" turns the check
	// off and takes the From header as it is, for a mailbox that only a trusted relay
	// writes to; the service warns about it when it starts.
	RequireAuthentication string `json:"requireAuthentication,omitempty"`
	// AuthServID is the authserv-id the receiving mail server writes at the start of its
	// Authentication-Results headers (often its host name); required unless
	// RequireAuthentication is "none". Only the topmost
	// Authentication-Results header counts, and only with this id: a sender can add its
	// own, even with this id, below it. The receiving server must also remove the
	// Authentication-Results headers that arrive from outside with its id (RFC 8601,
	// section 5): turn it on in the mail server, for example the option of OpenDMARC or
	// of the milter that writes the header that drops foreign ones.
	AuthServID string `json:"authServId,omitempty"`
	// MoveTo is the mailbox processed messages move to; empty marks them as seen.
	MoveTo string `json:"moveTo,omitempty"`
	// ErrorMailbox receives the messages Libredi cannot take: too large, unreadable, or
	// holding no file (see filePart). A person can look at them there. Empty marks them as
	// seen, and they are only reported to the caller.
	ErrorMailbox string `json:"errorMailbox,omitempty"`
	// MaxMessageSize sends larger messages to ErrorMailbox, in bytes; 25 MiB when zero.
	MaxMessageSize int64 `json:"maxMessageSize,omitempty"`
}

// Validate checks the configuration without reading the password. A missing AuthServID is not
// one of its errors but SenderCheck's: a configuration written before senders were checked by
// default still loads, and only that mailbox stays off (NewPoller refuses it).
func (c IMAPConfig) Validate() error {
	err := c.validate("imap", true)
	if len(c.AllowedSenders) == 0 {
		err = errors.Join(err, fmt.Errorf("imap %s: allowedSenders is required", c.Host))
	}
	switch c.Authentication() {
	case AuthNone, AuthDKIM, AuthDMARC:
	default:
		err = errors.Join(err, fmt.Errorf("imap %s: requireAuthentication must be dmarc, dkim or none, got %q", c.Host, c.RequireAuthentication))
	}
	return err
}

// SenderCheck says why the senders of this mailbox cannot be checked: no AuthServID while the
// check is on. A poller is never made without it.
func (c IMAPConfig) SenderCheck() error {
	if c.Authentication() != AuthNone && c.AuthServID == "" {
		return fmt.Errorf("imap %s: authServId is required to check senders: the authserv-id that "+
			"the receiving mail server writes in its Authentication-Results headers (or requireAuthentication: none, "+
			"which takes the From header as the sender wrote it)", c.Host)
	}
	return nil
}

// Authentication is the sender check in force: RequireAuthentication, or dmarc when empty.
func (c IMAPConfig) Authentication() string {
	if c.RequireAuthentication == "" {
		return AuthDMARC
	}
	return c.RequireAuthentication
}

// Why a mail is refused, as Poller.Rejected is told: codes for the logs, never the mail itself.
const (
	RefusedSender         = "SENDER_NOT_ALLOWED"       // From is not in allowedSenders
	RefusedAuthentication = "SENDER_NOT_AUTHENTICATED" // no DMARC or DKIM pass of the receiving server
)

// Received is one attachment stored in the archive.
type Received struct {
	Endpoint  string
	MessageID string // Message-ID header, for idempotency: the same message is never processed twice
	From      string
	Subject   string
	Filename  string
	Ref       archive.Ref
	Size      int64
}

// ErrRefused marks, in the error Deliver returns, a refusal of the file itself (over what its
// partner may send, an object of another size) rather than of the endpoint: the mail goes to the
// error mailbox and the poller goes on.
var ErrRefused = errors.New("the file is refused")

// Poller polls one mailbox.
type Poller struct {
	Endpoint string
	Config   IMAPConfig
	Archive  archive.Archive
	// Deliver hands an attachment over. It must be idempotent on MessageID and Ref: a crash
	// before the message is flagged delivers it again. An error that wraps ErrRefused refuses
	// that file only; any other permanent error (retry.Permanent) stops Run.
	Deliver func(ctx context.Context, r Received) error
	// Rejected, when set, is told about the mails refused, with the reason (RefusedSender or
	// RefusedAuthentication). A mail from a sender not allowed is marked as done; one whose
	// sender is not authenticated goes to the error mailbox, where a person can tell a partner
	// whose signatures broke from someone else.
	Rejected func(reason, from, messageID string)
	Leases   lease.Leaser
	Owner    string
	password string
}

// NewPoller validates the configuration and reads the password once.
func NewPoller(endpoint string, c IMAPConfig, getenv func(string) string) (*Poller, error) {
	if err := errors.Join(c.Validate(), c.SenderCheck()); err != nil {
		return nil, err
	}
	pw, err := c.Password.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	return &Poller{Endpoint: endpoint, Config: c, password: string(pw)}, nil
}

// PollOnce processes the unseen messages under the mailbox lease. It returns
// lease.ErrHeld when another replica holds it.
func (p *Poller) PollOnce(ctx context.Context) ([]Received, error) {
	var got []Received
	if p.Archive == nil || p.Deliver == nil || p.Leases == nil || p.Owner == "" {
		return nil, errors.New("imap poller: Archive, Deliver, Leases and Owner are required")
	}
	err := lease.Hold(ctx, p.Leases, "imap:"+p.Endpoint, p.Owner, time.Minute, func(ctx context.Context, h *lease.Held) error {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Minute) // bounds one poll
		defer cancel()
		var err error
		got, err = p.poll(ctx, h)
		return err
	})
	return got, err
}

func (p *Poller) dial(ctx context.Context) (*imapclient.Client, error) {
	c := p.Config
	tlsConfig, err := c.tlsConfig()
	if err != nil {
		return nil, err
	}
	port := c.Port
	if port == 0 {
		port = map[string]int{"": 993, TLSImplicit: 993, TLSStartTLS: 143, TLSNone: 143}[c.TLS]
	}
	conn, err := dialIdle(ctx, net.JoinHostPort(c.Host, strconv.Itoa(port)), c.timeout())
	if err != nil {
		return nil, err
	}
	options := &imapclient.Options{TLSConfig: tlsConfig}
	switch c.TLS {
	case "", TLSImplicit:
		return imapclient.New(tls.Client(conn, tlsConfig), options), nil
	case TLSStartTLS:
		client, err := imapclient.NewStartTLS(conn, options)
		if err != nil {
			_ = conn.Close()
		}
		return client, err
	default:
		return imapclient.New(conn, options), nil
	}
}

func (p *Poller) poll(ctx context.Context, h *lease.Held) ([]Received, error) {
	c := p.Config
	client, err := p.dial(ctx)
	if err != nil {
		return nil, fmt.Errorf("imap %s: connect: %w", c.Host, err)
	}
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer func() {
		if stop() {
			_ = client.Logout().Wait()
			_ = client.Close()
		}
	}()
	if err := client.Login(c.User, p.password).Wait(); err != nil {
		// Not retried by Run: a wrong password tried again and again may lock the account.
		return nil, retry.Permanent(fmt.Errorf("imap %s: login: %w", c.Host, err))
	}
	mailbox := c.Mailbox
	if mailbox == "" {
		mailbox = "INBOX"
	}
	if _, err := client.Select(mailbox, nil).Wait(); err != nil {
		return nil, fmt.Errorf("imap %s: select %s: %w", c.Host, mailbox, err)
	}
	search, err := client.UIDSearch(&imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, nil).Wait()
	if err != nil {
		return nil, fmt.Errorf("imap %s: search: %w", c.Host, err)
	}
	var got []Received
	var errs []error
	for _, uid := range search.AllUIDs() {
		if ctx.Err() != nil {
			return got, errors.Join(append(errs, ctx.Err())...)
		}
		r, err := p.process(ctx, client, h, uid)
		got = append(got, r...)
		if err != nil {
			errs = append(errs, fmt.Errorf("imap %s: message %d: %w", c.Host, uid, err))
		}
	}
	return got, errors.Join(errs...)
}

// process handles one message, then flags or moves it unless delivery failed.
func (p *Poller) process(ctx context.Context, client *imapclient.Client, h *lease.Held, uid imap.UID) ([]Received, error) {
	limit := p.Config.MaxMessageSize
	if limit <= 0 {
		limit = 25 << 20
	}
	uids := imap.UIDSetNum(uid)
	head, err := client.Fetch(uids, &imap.FetchOptions{Envelope: true, RFC822Size: true}).Collect()
	if err != nil || len(head) != 1 || head[0].Envelope == nil {
		return nil, errors.Join(errors.New("fetch envelope"), err)
	}
	env := head[0].Envelope
	from := ""
	if len(env.From) == 1 {
		from = env.From[0].Addr()
	}
	switch {
	case from == "" || !Allowed(from, p.Config.AllowedSenders):
		if p.Rejected != nil {
			p.Rejected(RefusedSender, from, env.MessageID)
		}
		return nil, p.done(client, uids)
	case head[0].RFC822Size > limit:
		return nil, errors.Join(fmt.Errorf("message of %d bytes over the %d limit", head[0].RFC822Size, limit), p.failed(client, uids))
	}

	section := &imap.FetchItemBodySection{Peek: true}
	body, err := client.Fetch(uids, &imap.FetchOptions{BodySection: []*imap.FetchItemBodySection{section}}).Collect()
	if err != nil || len(body) != 1 {
		return nil, errors.Join(errors.New("fetch body"), err)
	}
	// An "unknown charset" error is not one: see nextPart.
	raw := body[0].FindBodySection(section)
	reader, err := mail.CreateReader(bytes.NewReader(raw))
	if err != nil && !gomessage.IsUnknownCharset(err) {
		return nil, errors.Join(fmt.Errorf("parse: %w", err), p.failed(client, uids))
	}
	if mode := p.Config.Authentication(); mode != AuthNone && (!singleFrom(reader.Header, from) ||
		!Authenticated(reader.Header.Values("Authentication-Results"), domainOf(from), p.Config.AuthServID, mode)) {
		if p.Rejected != nil {
			p.Rejected(RefusedAuthentication, from, env.MessageID)
		}
		return nil, p.failed(client, uids)
	}
	messageID := env.MessageID
	if id, err := reader.Header.MessageID(); err == nil && id != "" {
		messageID = id
	}
	// The files are counted first, so that a mail that does not parse, holds no file or too
	// many delivers none. Marked as done, a mail without a file would be consumed without a
	// message, an error or a log.
	where := "marked as seen"
	if p.Config.ErrorMailbox != "" {
		where = "moved to " + p.Config.ErrorMailbox
	}
	switch n, err := countFiles(raw); {
	case err != nil:
		return nil, errors.Join(fmt.Errorf("parse: %w; %s", err, where), p.failed(client, uids))
	case n == 0:
		return nil, errors.Join(fmt.Errorf("no file in the mail: no attachment, and no part with a file name or an EDI type; %s", where),
			p.failed(client, uids))
	case n > maxFilesPerMail:
		return nil, errors.Join(fmt.Errorf("%d files in the mail, over the limit of %d; %s", n, maxFilesPerMail, where),
			p.failed(client, uids))
	}
	var got []Received
	var refused []error
	for i := 0; ; i++ {
		part, err := nextPart(reader)
		if err != nil {
			return got, fmt.Errorf("parse part %d: %w", i, err)
		}
		if part == nil {
			break
		}
		name, ok := filePart(part)
		if !ok {
			continue
		}
		ref, size, err := p.Archive.Put(ctx, part.Body)
		if err != nil {
			return got, fmt.Errorf("archive %q: %w", name, err)
		}
		r := Received{Endpoint: p.Endpoint, MessageID: messageID, From: from, Subject: env.Subject,
			Filename: safeName(name), Ref: ref, Size: size}
		if err := p.Deliver(ctx, r); err != nil {
			if errors.Is(err, ErrRefused) {
				// The other files of the mail go on; the mail goes to the error mailbox.
				refused = append(refused, refusedFile{fmt.Errorf("deliver %q: %w", name, err)})
				continue
			}
			return got, fmt.Errorf("deliver %q: %w", name, err)
		}
		got = append(got, r)
	}
	if err := h.Confirm(ctx); err != nil {
		return got, errors.Join(append(refused, err)...)
	}
	if len(refused) > 0 {
		return got, errors.Join(append(refused, fmt.Errorf("%d of the files refused for good; %s", len(refused), where),
			p.failed(client, uids))...)
	}
	return got, p.done(client, uids)
}

// refusedFile is a file Deliver refused for good. It does not unwrap, so that its permanence
// stays the file's and never stops the poller, as a permanent error of the endpoint itself (a
// refused login, a token refused by the api) still does. Its code reaches the logs instead.
type refusedFile struct{ err error }

func (r refusedFile) Error() string { return r.err.Error() }

// Code is the errorCode of the logs (obs.Coder).
func (r refusedFile) Code() string { return "FILE_REFUSED" }

// maxFilesPerMail bounds what one mail can create: an EDI mail carries a few files, and a mail of
// many small parts would otherwise make as many messages.
const maxFilesPerMail = 100

// countFiles reads a whole mail and counts its files, or says why it does not parse.
func countFiles(raw []byte) (int, error) {
	reader, err := mail.CreateReader(bytes.NewReader(raw))
	if err != nil && !gomessage.IsUnknownCharset(err) {
		return 0, err
	}
	n := 0
	for {
		part, err := nextPart(reader)
		if err != nil || part == nil {
			return n, err
		}
		if _, ok := filePart(part); ok {
			n++
		}
	}
}

// encodings are the transfer encodings go-message decodes.
var encodings = map[string]bool{"": true, "7bit": true, "8bit": true, "binary": true, "base64": true, "quoted-printable": true}

// nextPart returns the next part of a mail, or nil after the last one. A text part in a charset
// other than UTF-8 or US-ASCII comes with an "unknown charset" error and its bytes as sent, which
// is what an interchange in ISO 8859-1 (UNOC) needs: Libredi registers no charset converter, and
// that error is not one. A part in a transfer encoding go-message cannot decode is one, even when
// the charset error hides it, since its bytes would be taken undecoded.
func nextPart(reader *mail.Reader) (*mail.Part, error) {
	part, err := reader.NextPart()
	if errors.Is(err, io.EOF) {
		return nil, nil
	}
	if err != nil && (part == nil || !gomessage.IsUnknownCharset(err)) {
		return nil, err
	}
	if h, ok := headerOf(part); ok {
		if enc := token(h.Get("Content-Transfer-Encoding")); !encodings[enc] {
			return nil, fmt.Errorf("unknown transfer encoding %q", enc)
		}
	}
	return part, nil
}

func headerOf(part *mail.Part) (gomessage.Header, bool) {
	switch h := part.Header.(type) {
	case *mail.AttachmentHeader:
		return h.Header, true
	case *mail.InlineHeader:
		return h.Header, true
	}
	return gomessage.Header{}, false
}

// singleFrom reports whether a mail has one From header, of one address, the one the IMAP
// server read: the receiving server's verdict is about that header and the allow-list about
// that address, so they must be the same.
func singleFrom(h mail.Header, from string) bool {
	if len(h.Values("From")) != 1 {
		return false
	}
	list, err := h.AddressList("From")
	return err == nil && len(list) == 1 && strings.EqualFold(list[0].Address, from)
}

// ediTypes are the media types of EDI interchanges (RFC 1767).
var ediTypes = map[string]bool{
	"application/edifact":     true,
	"application/edi-x12":     true,
	"application/edi-consent": true,
}

// filePart says whether a part of a mail is a file to take, and gives its name, which may be
// empty. A file is a part sent as an attachment; a part of an EDI type; a part that is neither
// text nor marked inline, as go-message reads it; or a part that has a file name, inline or text,
// as EDI translators often send them. A picture that the HTML body shows (a logo or a signature,
// inline, with a Content-ID) is not a file, nor is the text of the mail without a file name.
func filePart(part *mail.Part) (string, bool) {
	h, ok := headerOf(part)
	if !ok {
		return "", false
	}
	disp, dispParams, err := h.ContentDisposition()
	if err != nil {
		disp = h.Get("Content-Disposition")
	}
	mediaType, typeParams, err := h.ContentType()
	if err != nil {
		mediaType = h.Get("Content-Type")
	}
	disp, mediaType = token(disp), token(mediaType)
	name := dispParams["filename"]
	if name == "" {
		name = typeParams["name"]
	}
	switch {
	case disp == "attachment", ediTypes[mediaType]:
		return name, true
	case disp != "inline" && !strings.HasPrefix(mediaType, "text/"):
		return name, true
	case strings.HasPrefix(mediaType, "image/") && h.Get("Content-Id") != "":
		return "", false
	}
	return name, name != ""
}

// token keeps the value of a header without its parameters, in lower case: a header that does
// not parse is still read for what it says.
func token(v string) string {
	v, _, _ = strings.Cut(v, ";")
	return strings.ToLower(strings.TrimSpace(v))
}

// failed moves a message Libredi cannot take to the error mailbox, where a person sees it,
// or marks it as seen when there is none.
func (p *Poller) failed(client *imapclient.Client, uids imap.UIDSet) error {
	if p.Config.ErrorMailbox != "" {
		_, err := client.Move(uids, p.Config.ErrorMailbox).Wait()
		return err
	}
	return p.markSeen(client, uids)
}

func (p *Poller) markSeen(client *imapclient.Client, uids imap.UIDSet) error {
	return client.Store(uids, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close()
}

func (p *Poller) done(client *imapclient.Client, uids imap.UIDSet) error {
	if p.Config.MoveTo != "" {
		_, err := client.Move(uids, p.Config.MoveTo).Wait()
		return err
	}
	return p.markSeen(client, uids)
}

// safeName keeps the last path element of an attachment name, decoded, without control
// characters: senders choose it, and it may end up as a file name.
func safeName(name string) string {
	if decoded, err := new(mime.WordDecoder).DecodeHeader(name); err == nil {
		name = decoded
	}
	name = path.Base(strings.ReplaceAll(name, `\`, "/"))
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, name)
	if name == "." || name == "/" || name == ".." {
		return ""
	}
	return name
}

// Run polls every interval until ctx is done. Polls skipped because another replica holds
// the lease are silent; other errors go to onError, which may be nil. A failed login stops
// Run after reporting it.
func (p *Poller) Run(ctx context.Context, interval time.Duration, onError func(error)) error {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		_, err := p.PollOnce(ctx)
		if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			if onError != nil {
				onError(err)
			}
			if retry.IsPermanent(err) {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}
