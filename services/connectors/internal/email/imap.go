package email

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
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
	// only stops mistakes, not an attacker. Set RequireAuthentication so that the
	// receiving server's own DKIM or DMARC verdict must vouch for the From domain.
	AllowedSenders []string `json:"allowedSenders"`
	// RequireAuthentication is "dkim" or "dmarc": a message is accepted only with an
	// Authentication-Results header from AuthServID that has dkim=pass aligned with the
	// From domain, or dmarc=pass for it. Empty accepts the From header as it is.
	RequireAuthentication string `json:"requireAuthentication,omitempty"`
	// AuthServID is the authserv-id the receiving mail server writes at the start of its
	// Authentication-Results headers (often its host name). Only the topmost
	// Authentication-Results header counts, and only with this id: a sender can add its
	// own, even with this id, below it. The receiving server must also remove the
	// Authentication-Results headers that arrive from outside with its id (RFC 8601,
	// section 5): turn it on in the mail server, for example the option of OpenDMARC or
	// of the milter that writes the header that drops foreign ones.
	AuthServID string `json:"authServId,omitempty"`
	// MoveTo is the mailbox processed messages move to; empty marks them as seen.
	MoveTo string `json:"moveTo,omitempty"`
	// ErrorMailbox receives the messages Libredi cannot take: too large or unreadable.
	// A person can look at them there. Empty marks them as seen, and they are only
	// reported to the caller.
	ErrorMailbox string `json:"errorMailbox,omitempty"`
	// MaxMessageSize sends larger messages to ErrorMailbox, in bytes; 25 MiB when zero.
	MaxMessageSize int64 `json:"maxMessageSize,omitempty"`
}

// Validate checks the configuration without reading the password.
func (c IMAPConfig) Validate() error {
	err := c.validate("imap", true)
	if len(c.AllowedSenders) == 0 {
		err = errors.Join(err, fmt.Errorf("imap %s: allowedSenders is required", c.Host))
	}
	switch c.RequireAuthentication {
	case "":
	case AuthDKIM, AuthDMARC:
		if c.AuthServID == "" {
			err = errors.Join(err, fmt.Errorf("imap %s: requireAuthentication needs authServId", c.Host))
		}
	default:
		err = errors.Join(err, fmt.Errorf("imap %s: requireAuthentication must be dkim or dmarc, got %q", c.Host, c.RequireAuthentication))
	}
	return err
}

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

// Poller polls one mailbox.
type Poller struct {
	Endpoint string
	Config   IMAPConfig
	Archive  archive.Archive
	// Deliver hands an attachment over. It must be idempotent on MessageID and Ref: a crash
	// before the message is flagged delivers it again.
	Deliver func(ctx context.Context, r Received) error
	// Rejected, when set, is told about messages from senders not allowed.
	Rejected func(from, messageID string)
	// TooLarge, when set, is told of a message or an attachment over its limit: the message
	// goes to the error mailbox, where a person sees it, instead of being tried again.
	TooLarge func(what string, size int64)
	Leases   lease.Leaser
	Owner    string
	password string

	// The messages whose reading stopped early, by the connection closed: they go to the error
	// mailbox through the next connection, before anything of them is read. Their UIDs hold while the
	// mailbox keeps its UIDVALIDITY. PollOnce is not called concurrently (Run calls it in turn).
	cut      []imap.UID
	validity uint32
}

// NewPoller validates the configuration and reads the password once.
func NewPoller(endpoint string, c IMAPConfig, getenv func(string) string) (*Poller, error) {
	if err := c.Validate(); err != nil {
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

// dial connects to the server. It returns the TCP connection under the client too: closing it
// stops the client at once, even in the middle of a literal it waits for (imapclient's Close
// waits for its reader, which waits for the literal to be read to its end).
func (p *Poller) dial(ctx context.Context) (*imapclient.Client, net.Conn, error) {
	c := p.Config
	tlsConfig, err := c.tlsConfig()
	if err != nil {
		return nil, nil, err
	}
	port := c.Port
	if port == 0 {
		port = map[string]int{"": 993, TLSImplicit: 993, TLSStartTLS: 143, TLSNone: 143}[c.TLS]
	}
	conn, err := dialIdle(ctx, net.JoinHostPort(c.Host, strconv.Itoa(port)), c.timeout())
	if err != nil {
		return nil, nil, err
	}
	options := &imapclient.Options{TLSConfig: tlsConfig}
	switch c.TLS {
	case "", TLSImplicit:
		return imapclient.New(tls.Client(conn, tlsConfig), options), conn, nil
	case TLSStartTLS:
		client, err := imapclient.NewStartTLS(conn, options)
		if err != nil {
			_ = conn.Close()
		}
		return client, conn, err
	default:
		return imapclient.New(conn, options), conn, nil
	}
}

// maxCutsPerPoll bounds the connections a poll closes in the middle of a message, and opens
// again: each read up to a message's limit.
const maxCutsPerPoll = 8

// poll processes the unseen messages. A message whose reading stops early closes the
// connection; the poll goes on through a new one, which first moves that message to the error
// mailbox: messages over their limit do not hold the others back for a poll each.
func (p *Poller) poll(ctx context.Context, h *lease.Held) ([]Received, error) {
	var got []Received
	var errs []error
	tried := map[imap.UID]bool{} // processed in this poll, whatever came of it
	for cuts := 0; ; cuts++ {
		r, cut, err := p.session(ctx, h, tried)
		got = append(got, r...)
		if err != nil {
			errs = append(errs, err)
		}
		if !cut || cuts >= maxCutsPerPoll || ctx.Err() != nil {
			return got, errors.Join(errs...)
		}
	}
}

// session processes, through one connection, the unseen messages not tried yet. cut is true
// when it closed the connection in the middle of a message.
func (p *Poller) session(ctx context.Context, h *lease.Held, tried map[imap.UID]bool) (got []Received, cut bool, err error) {
	c := p.Config
	client, conn, err := p.dial(ctx)
	if err != nil {
		return nil, false, fmt.Errorf("imap %s: connect: %w", c.Host, err)
	}
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer func() {
		if stop() && !cut {
			_ = client.Logout().Wait()
			_ = client.Close()
		}
	}()
	if err := client.Login(c.User, p.password).Wait(); err != nil {
		// Not retried by Run: a wrong password tried again and again may lock the account.
		return nil, false, retry.Permanent(fmt.Errorf("imap %s: login: %w", c.Host, err))
	}
	mailbox := c.Mailbox
	if mailbox == "" {
		mailbox = "INBOX"
	}
	selected, err := client.Select(mailbox, nil).Wait()
	if err != nil {
		return nil, false, fmt.Errorf("imap %s: select %s: %w", c.Host, mailbox, err)
	}
	if selected.UIDValidity != p.validity {
		p.cut, p.validity = nil, selected.UIDValidity
		clear(tried) // the UIDs name other messages now
	}
	search, err := client.UIDSearch(&imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, nil).Wait()
	if err != nil {
		return nil, false, fmt.Errorf("imap %s: search: %w", c.Host, err)
	}
	unseen := search.AllUIDs()
	p.cut = slices.DeleteFunc(p.cut, func(uid imap.UID) bool { return !slices.Contains(unseen, uid) })
	// The messages cut before go first, so that a new cut does not leave them for a later poll.
	slices.SortStableFunc(unseen, func(a, b imap.UID) int {
		return cmpBool(!slices.Contains(p.cut, a), !slices.Contains(p.cut, b))
	})
	var errs []error
	for _, uid := range unseen {
		if ctx.Err() != nil {
			return got, false, errors.Join(append(errs, ctx.Err())...)
		}
		if tried[uid] && !slices.Contains(p.cut, uid) {
			continue // a message cut in this poll is tried again: to be moved
		}
		tried[uid] = true
		r, err := p.process(ctx, client, conn, h, uid)
		got = append(got, r...)
		if _, later := retry.AfterOf(err); later {
			// The intake asked to wait (a partner's quota): no other message before it says.
			return got, false, errors.Join(append(errs, fmt.Errorf("imap %s: message %d: %w", c.Host, uid, err))...)
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("imap %s: message %d: %w", c.Host, uid, retry.NotPermanent(err)))
		}
		if errors.Is(err, errConnectionCut) {
			return got, true, errors.Join(errs...)
		}
	}
	return got, false, errors.Join(errs...)
}

func cmpBool(a, b bool) int {
	switch {
	case a == b:
		return 0
	case !a:
		return -1
	default:
		return 1
	}
}

// process handles one message, then flags or moves it unless delivery failed.
func (p *Poller) process(ctx context.Context, client *imapclient.Client, conn net.Conn, h *lease.Held, uid imap.UID) ([]Received, error) {
	limit := p.Config.MaxMessageSize
	if limit <= 0 {
		limit = 25 << 20
	}
	uids := imap.UIDSetNum(uid)
	if i := slices.Index(p.cut, uid); i >= 0 {
		// Reported when its reading stopped. It stays on the list until it is moved.
		if err := p.failed(client, uids); err != nil {
			return nil, err
		}
		p.cut = slices.Delete(p.cut, i, i+1)
		return nil, nil
	}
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
			p.Rejected(from, env.MessageID)
		}
		return nil, p.done(client, uids)
	case head[0].RFC822Size > limit:
		return nil, errors.Join(fmt.Errorf("message of %d bytes over the %d limit", head[0].RFC822Size, limit), p.failed(client, uids))
	}

	// The message is read as it comes, never past the limit: the server's RFC822.SIZE is its
	// own word. The fetch is read to its end before the next command on the connection, unless
	// the reading stopped early.
	section := &imap.FetchItemBodySection{Peek: true}
	fetch := client.Fetch(uids, &imap.FetchOptions{BodySection: []*imap.FetchItemBodySection{section}})
	got, outcome, err := p.parts(ctx, fetch.Next(), limit, from, env)
	if outcome == fail && errors.Is(err, archive.ErrTooLarge) {
		// Stopped before the end of the message: the rest is not read off the connection (it
		// may be as large as the server says). The connection goes first, so that what the
		// client still waits for ends at once; the next connection moves the message to the
		// error mailbox before reading anything of it.
		_ = conn.Close()
		_ = fetch.Close()
		_ = client.Close()
		p.cut = append(p.cut, uid)
		return got, fmt.Errorf("%w: %w", errConnectionCut, err)
	}
	closeErr := fetch.Close()
	switch outcome {
	case refuse:
		if p.Rejected != nil {
			p.Rejected(from, env.MessageID)
		}
		return nil, p.done(client, uids)
	case fail:
		return got, errors.Join(err, p.failed(client, uids))
	case keep:
		return got, errors.Join(err, closeErr)
	}
	if closeErr != nil {
		return got, closeErr
	}
	if err := h.Confirm(ctx); err != nil {
		return got, err
	}
	return got, p.done(client, uids)
}

// What becomes of a message once its parts are read.
type outcome int

const (
	keep   outcome = iota // an error worth trying again: the message stays as it is
	take                  // every attachment delivered: flagged or moved as done
	refuse                // not from whom it says: done, without delivery
	fail                  // never to be taken (too large, unreadable): to the error mailbox
)

// parts reads the body of msg, at most limit bytes of it, and archives and delivers its
// attachments one by one, as they come.
func (p *Poller) parts(ctx context.Context, msg *imapclient.FetchMessageData, limit int64, from string, env *imap.Envelope) ([]Received, outcome, error) {
	if msg == nil {
		return nil, keep, errors.New("fetch body: no message")
	}
	var literal imap.LiteralReader
	for item := msg.Next(); item != nil; item = msg.Next() {
		if b, ok := item.(imapclient.FetchItemDataBodySection); ok {
			literal = b.Literal
			break
		}
	}
	if literal == nil {
		return nil, keep, errors.New("fetch body: no body")
	}
	if literal.Size() > limit {
		p.tooLarge("message", literal.Size())
		return nil, fail, fmt.Errorf("%w: message of %d bytes over the %d limit", archive.ErrTooLarge, literal.Size(), limit)
	}
	// body knows whether the message passed its limit, whatever the parser makes of the error.
	body := &watched{r: archive.AtMost(literal, limit)}
	reader, err := mail.CreateReader(body)
	if err != nil {
		return nil, fail, fmt.Errorf("parse: %w", err)
	}
	if mode := p.Config.RequireAuthentication; mode != "" &&
		!Authenticated(reader.Header.Values("Authentication-Results"), domainOf(from), p.Config.AuthServID, mode) {
		return nil, refuse, nil
	}
	messageID := env.MessageID
	if id, err := reader.Header.MessageID(); err == nil && id != "" {
		messageID = id
	}
	var got []Received
	for i := 0; ; i++ {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if body.over {
			p.tooLarge("message", limit+1)
			return got, fail, fmt.Errorf("%w: message over the %d limit", archive.ErrTooLarge, limit)
		}
		if err != nil {
			return got, keep, fmt.Errorf("parse part %d: %w", i, err)
		}
		h, ok := part.Header.(*mail.AttachmentHeader)
		if !ok {
			continue
		}
		name, _ := h.Filename()
		ref, size, err := p.Archive.Put(ctx, part.Body)
		if body.over || errors.Is(err, archive.ErrTooLarge) {
			// Over the endpoint's maximum: never to be taken, tried again at every poll otherwise.
			p.tooLarge(safeName(name), size)
			return got, fail, fmt.Errorf("archive %q: %w", name, archive.ErrTooLarge)
		}
		if err != nil {
			return got, keep, fmt.Errorf("archive %q: %w", name, err)
		}
		r := Received{Endpoint: p.Endpoint, MessageID: messageID, From: from, Subject: env.Subject,
			Filename: safeName(name), Ref: ref, Size: size}
		if err := p.Deliver(ctx, r); err != nil {
			if retry.IsPermanent(err) {
				// Refused for good (the intake's 413): to the error mailbox, not tried again.
				return got, fail, fmt.Errorf("deliver %q: refused: %w", name, err)
			}
			return got, keep, fmt.Errorf("deliver %q: %w", name, err)
		}
		got = append(got, r)
	}
	return got, take, nil
}

// watched reads r and remembers whether it passed its limit.
type watched struct {
	r    io.Reader
	over bool
}

func (w *watched) Read(b []byte) (int, error) {
	n, err := w.r.Read(b)
	if errors.Is(err, archive.ErrTooLarge) {
		w.over = true
	}
	return n, err
}

func (p *Poller) tooLarge(what string, size int64) {
	if p.TooLarge != nil {
		p.TooLarge(what, size)
	}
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
		// The interval, or the wait the intake asked for (Retry-After), whichever is longer.
		timer := time.NewTimer(retry.Wait(err, interval))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
	}
}

// errConnectionCut ends a session whose connection was closed in the middle of a message.
var errConnectionCut = errors.New("connection closed in the middle of a message over its limit: to the error mailbox through the next connection")
