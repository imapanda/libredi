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
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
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
	// RequireAuthentication is "none". Only its own headers at the top of the mail count
	// (Authenticated says which): the receiving server must report the check for every mail,
	// and remove the headers that arrive from outside with its id (RFC 8601, section 5).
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
	// Blank is missing: an authserv-id of spaces would match no header, and every mail would go to
	// the error mailbox with the endpoint on and the gauge at 0.
	if c.Authentication() != AuthNone && strings.TrimSpace(c.AuthServID) == "" {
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

// Refusal is a mail refused for its sender, as Poller.Rejected is told. Code and Reason are from
// bounded sets, for the logs and a metric; From and MessageID are what the mail says.
type Refusal struct {
	Code            string // RefusedSender or RefusedAuthentication
	Reason          string // with RefusedAuthentication, why: ReasonNoVerdict and the others
	From, MessageID string
}

// The codes of a Refusal.
const (
	RefusedSender         = "SENDER_NOT_ALLOWED"       // From is not in allowedSenders
	RefusedAuthentication = "SENDER_NOT_AUTHENTICATED" // no DMARC or DKIM pass of the receiving server
)

// Received is one attachment stored in the archive.
type Received struct {
	Endpoint  string
	MessageID string // Message-ID header
	// MailID names the mail, for idempotency: its Message-ID, or its place in the mailbox when
	// it has none. The same mail is never processed twice; the same file in another mail is.
	MailID   string
	From     string
	Subject  string
	Filename string
	Ref      archive.Ref
	Size     int64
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
	// Deliver hands an attachment over. It must be idempotent on MailID, Filename and Ref: a crash
	// before the message is flagged delivers it again. An error that wraps ErrRefused refuses
	// that file only, and its mail goes to the error mailbox; any other error leaves the mail
	// for a later poll.
	Deliver func(ctx context.Context, r Received) error
	// Rejected, when set, is told about the mails refused. A mail from a sender not allowed is
	// marked as done; one whose sender is not authenticated goes to the error mailbox, where a
	// person can tell a partner whose signatures broke from someone else.
	Rejected func(Refusal)
	// TooLarge, when set, is told of a message or an attachment over its limit: the message
	// goes to the error mailbox, where a person sees it, instead of being tried again.
	TooLarge func(what string, size int64)
	// SetAside, when set, is told of each message that holds no file to take (none, too many, or not a
	// mail that can be read) or a file refused for good, once it is in the error mailbox.
	SetAside func()
	// RefusedPause, when set, is how long every replica leaves the mailbox alone once it refused the login, or
	// this poller for another reason that trying again could make worse: Run goes on after it, where it
	// ends without.
	RefusedPause time.Duration
	// Polled, when set, is told of each poll that went through every unseen message, clean when none
	// failed. Not of one that stopped on the way: the server or the intake no longer answered.
	Polled   func(clean bool)
	Leases   lease.Leaser
	Owner    string
	password string

	// The messages whose reading stopped early, by the connection closed: they go to the error
	// mailbox through the next connection, before anything of them is read. Their UIDs hold while the
	// mailbox keeps its UIDVALIDITY. PollOnce is not called concurrently (Run calls it in turn).
	cut      []imap.UID
	validity uint32
	through  bool              // the last poll went through every unseen message
	stopped  map[imap.UID]bool // the messages earlier polls stopped at: they go last
	// The logins refused in a row, for other reasons than their credentials.
	failedLogins int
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
	got, _, err := p.pollOnce(ctx, 0)
	return got, err
}

func (p *Poller) leaseKey() string { return "imap:" + p.Endpoint }

// pollOnce is PollOnce, and the wait before the next poll: with an interval, every replica
// leaves the mailbox alone until then.
func (p *Poller) pollOnce(ctx context.Context, interval time.Duration) (got []Received, wait time.Duration, err error) {
	// What a server or a mail holds, a library parses: a panic there is the failure of this mailbox.
	defer obs.Recovered(&err)
	wait = interval
	if p.Archive == nil || p.Deliver == nil || p.Leases == nil || p.Owner == "" {
		return nil, wait, errors.New("imap poller: Archive, Deliver, Leases and Owner are required")
	}
	err = lease.Hold(ctx, p.Leases, p.leaseKey(), p.Owner, time.Minute, func(ctx context.Context, h *lease.Held) error {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Minute) // bounds one poll
		defer cancel()
		var err error
		got, err = p.poll(ctx, h)
		if interval > 0 {
			wait = p.waitAfter(err, interval)
			h.Rest(wait)
		}
		return err
	})
	return got, wait, err
}

// waitAfter is the wait after a poll: the interval, or the wait the intake asked for
// (Retry-After), whichever is longer; longer each time after login failures in a row.
func (p *Poller) waitAfter(err error, interval time.Duration) time.Duration {
	var failed loginFailed
	if errors.As(err, &failed) {
		p.failedLogins++
	} else {
		p.failedLogins = 0
	}
	wait := retry.Wait(err, interval)
	if retry.IsPermanent(err) {
		return max(wait, p.RefusedPause)
	}
	if p.failedLogins > 1 {
		wait = max(wait, loginBackoff(interval, p.failedLogins))
	}
	return wait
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
	p.through = false
	for cuts := 0; ; cuts++ {
		r, cut, err := p.session(ctx, h, tried)
		got = append(got, r...)
		if err != nil {
			errs = append(errs, err)
		}
		if !cut || cuts >= maxCutsPerPoll || ctx.Err() != nil {
			if p.Polled != nil && p.through {
				p.Polled(len(errs) == 0)
			}
			return got, errors.Join(errs...)
		}
	}
}

// session processes, through one connection, the unseen messages not tried yet. cut is true
// when it closed the connection, or lost it, in the middle of a message: the poll goes on with
// the others, so that a message a server cannot send does not hold them back.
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
		return nil, false, loginError(c.Host, err)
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
		p.cut, p.stopped, p.validity = nil, nil, selected.UIDValidity
		clear(tried) // the UIDs name other messages now
	}
	search, err := client.UIDSearch(&imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, nil).Wait()
	if err != nil {
		return nil, false, fmt.Errorf("imap %s: search: %w", c.Host, err)
	}
	unseen := search.AllUIDs()
	p.cut = slices.DeleteFunc(p.cut, func(uid imap.UID) bool { return !slices.Contains(unseen, uid) })
	stopped := map[imap.UID]bool{}
	for _, uid := range unseen {
		if p.stopped[uid] {
			stopped[uid] = true
		}
	}
	p.stopped = stopped
	// The messages cut before go first, so that a new cut does not leave them for a later poll;
	// those an earlier poll stopped at go last, so that they do not hold the others back.
	slices.SortStableFunc(unseen, func(a, b imap.UID) int {
		if c := cmpBool(!slices.Contains(p.cut, a), !slices.Contains(p.cut, b)); c != 0 {
			return c
		}
		return cmpBool(p.stopped[a], p.stopped[b])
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
			// The intake asked to wait (a partner's quota), or refuses what is not the file's: no
			// other message in this poll.
			p.stopped[uid] = true
			return got, false, errors.Join(append(errs, fmt.Errorf("imap %s: message %d: %w", c.Host, uid, err))...)
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("imap %s: message %d: %w", c.Host, uid, retry.NotPermanent(err)))
		}
		if errors.Is(err, errConnectionLost) {
			p.stopped[uid] = true // last in the next poll: a poll connects again so many times only
		}
		if errors.Is(err, errConnectionCut) || errors.Is(err, errConnectionLost) {
			return got, true, errors.Join(errs...)
		}
	}
	p.through = true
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
		p.rejected(Refusal{Code: RefusedSender, From: from, MessageID: env.MessageID})
		return nil, p.done(client, uids)
	case head[0].RFC822Size > limit:
		p.tooLarge("message", head[0].RFC822Size)
		return nil, errors.Join(fmt.Errorf("message of %d bytes over the %d limit", head[0].RFC822Size, limit), p.failed(client, uids))
	}

	// The body is read as it comes, never past the limit: the server's RFC822.SIZE is its own
	// word. A body over the limit is not read to its end (it may be as large as the server
	// says): the connection goes first, so that what the client still waits for ends at once,
	// and the next connection moves the message to the error mailbox before reading anything
	// of it. A body within the limit is held, as the parsing below reads it twice.
	section := &imap.FetchItemBodySection{Peek: true}
	fetch := client.Fetch(uids, &imap.FetchOptions{BodySection: []*imap.FetchItemBodySection{section}})
	raw, err := readBody(fetch.Next(), limit)
	if errors.Is(err, archive.ErrTooLarge) {
		p.tooLarge("message", limit+1)
		_ = conn.Close()
		_ = fetch.Close()
		_ = client.Close()
		p.cut = append(p.cut, uid)
		return nil, fmt.Errorf("%w: %w", errConnectionCut, err)
	}
	if errors.Is(err, errNoBody) {
		// Nothing was being read: the end of the fetch says whether the server answered so.
		closeErr := fetch.Close()
		if closeErr == nil {
			return nil, fmt.Errorf("fetch body: %w", err)
		}
		err = closeErr
	}
	if err != nil {
		// The connection failed in the middle of the message. The client goes first: until its
		// reader has stopped, closing the fetch would read the rest of the message next to it.
		// (Above, that reader waits for a literal that nobody reads any more: the fetch goes first.)
		_ = conn.Close()
		_ = client.Close()
		_ = fetch.Close()
		return nil, fmt.Errorf("fetch body: %w: %w", errConnectionLost, err)
	}
	if err := fetch.Close(); err != nil {
		return nil, fmt.Errorf("fetch body: %w", err)
	}
	// An "unknown charset" error is not one: see nextPart.
	reader, err := mail.CreateReader(bytes.NewReader(raw))
	if err != nil && !gomessage.IsUnknownCharset(err) {
		return nil, errors.Join(fmt.Errorf("parse: %w", err), p.failed(client, uids))
	}
	if ok, why := p.authenticated(reader.Header, from); !ok {
		p.rejected(Refusal{Code: RefusedAuthentication, Reason: why, From: from, MessageID: env.MessageID})
		return nil, p.toErrorMailbox(client, uids)
	}
	messageID := env.MessageID
	if id, err := reader.Header.MessageID(); err == nil && id != "" {
		messageID = id
	}
	mailID := messageID
	if mailID == "" {
		mailID = fmt.Sprintf("uid:%d:%d", p.validity, uid)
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
	// What stops a mail part-way says the files refused before it too, so that no refusal
	// goes unsaid.
	stopped := func(errs ...error) error { return errors.Join(append(slices.Clone(refused), errs...)...) }
	for i := 0; ; i++ {
		part, err := nextPart(reader)
		if err != nil {
			return got, stopped(fmt.Errorf("parse part %d: %w", i, err))
		}
		if part == nil {
			break
		}
		name, ok := filePart(part)
		if !ok {
			continue
		}
		ref, size, err := p.Archive.Put(ctx, part.Body)
		if errors.Is(err, archive.ErrTooLarge) {
			// Over the endpoint's maximum: never to be taken, tried again at every poll otherwise.
			p.tooLarge(safeName(name), size)
			return got, stopped(fmt.Errorf("archive %q: %w; %s", name, err, where), p.failed(client, uids))
		}
		if err != nil {
			return got, stopped(fmt.Errorf("archive %q: %w", name, err))
		}
		r := Received{Endpoint: p.Endpoint, MessageID: messageID, MailID: mailID, From: from, Subject: env.Subject,
			Filename: safeName(name), Ref: ref, Size: size}
		if err := p.Deliver(ctx, r); err != nil {
			if errors.Is(err, ErrRefused) {
				// The other files of the mail go on; the mail goes to the error mailbox.
				refused = append(refused, refusedFile{fmt.Errorf("deliver %q: %w", name, err)})
				continue
			}
			return got, stopped(fmt.Errorf("deliver %q: %w", name, err))
		}
		got = append(got, r)
	}
	if err := h.Confirm(ctx); err != nil {
		return got, stopped(err)
	}
	if len(refused) > 0 {
		return got, stopped(fmt.Errorf("%d of the files refused for good; %s", len(refused), where),
			p.failed(client, uids))
	}
	return got, p.done(client, uids)
}

// fieldsOf are the header fields of a mail, top first.
func fieldsOf(h mail.Header) []Field {
	var fields []Field
	for f := h.Fields(); f.Next(); {
		fields = append(fields, Field{f.Key(), f.Value()})
	}
	return fields
}

// refusedFile is a file Deliver refused for good. It does not unwrap: its permanence stays the
// file's (poll strips the mark of a mail's error anyway, so that only a refused login stops the
// poller), and its code, FILE_REFUSED, is what the logs say of it.
type refusedFile struct{ err error }

func (r refusedFile) Error() string { return r.err.Error() }

// Code is the errorCode of the logs (obs.Coder).
func (r refusedFile) Code() string { return "FILE_REFUSED" }

// readBody reads the body section of msg, at most limit bytes of it: a larger one fails with
// archive.ErrTooLarge, read no further than the limit.
func readBody(msg *imapclient.FetchMessageData, limit int64) ([]byte, error) {
	if msg == nil {
		return nil, errNoBody
	}
	for item := msg.Next(); item != nil; item = msg.Next() {
		b, ok := item.(imapclient.FetchItemDataBodySection)
		if !ok {
			continue
		}
		if b.Literal == nil {
			return nil, errNoBody
		}
		if b.Literal.Size() > limit {
			return nil, fmt.Errorf("%w: message of %d bytes over the %d limit", archive.ErrTooLarge, b.Literal.Size(), limit)
		}
		raw, err := io.ReadAll(archive.AtMost(b.Literal, limit))
		if err == nil && int64(len(raw)) < b.Literal.Size() {
			err = io.ErrUnexpectedEOF // the client ends a literal cut short as one read whole
		}
		return raw, err
	}
	return nil, errNoBody
}

// errNoBody is a fetch that ended without the body of the message.
var errNoBody = errors.New("the server sent no body for the message")

// authenticated reports whether the sender of a mail is checked, and why not.
func (p *Poller) authenticated(h mail.Header, from string) (bool, string) {
	mode := p.Config.Authentication()
	switch {
	case mode == AuthNone:
		return true, ""
	case !singleFrom(h, from):
		return false, ReasonSeveralSenders
	}
	return Authenticated(fieldsOf(h), domainOf(from), p.Config.AuthServID, mode)
}

func (p *Poller) rejected(r Refusal) {
	if p.Rejected != nil {
		p.Rejected(r)
	}
}

func (p *Poller) tooLarge(what string, size int64) {
	if p.TooLarge != nil {
		p.TooLarge(what, size)
	}
}

// maxFilesPerMail bounds what one mail can create: an EDI mail carries a few files, and a mail of
// many small parts would otherwise make as many messages.
const maxFilesPerMail = 100

// maxNesting bounds the multiparts inside multiparts of a mail. Each one is read through all those
// around it, so that the time to read a mail grows with the square of their number, and a mail that
// people or programs write has a few: an answer with files, forwarded, signed.
const maxNesting = 20

var errNesting error = nestedTooDeep{}

type nestedTooDeep struct{}

func (nestedTooDeep) Error() string { return fmt.Sprintf("parts nested more than %d deep", maxNesting) }

// Code is the errorCode of the logs (obs.Coder).
func (nestedTooDeep) Code() string { return "MAIL_NESTED_TOO_DEEP" }

// checkNesting fails with errNesting when a mail nests its parts too deep, before any of them is
// read. What else is wrong with the mail is countFiles's to say.
func checkNesting(raw []byte) error {
	entity, err := gomessage.Read(bytes.NewReader(raw))
	if entity == nil {
		return err
	}
	err = entity.Walk(func(path []int, _ *gomessage.Entity, _ error) error {
		if len(path) > maxNesting {
			return errNesting
		}
		return nil
	})
	if errors.Is(err, errNesting) {
		return err
	}
	return nil
}

// countFiles reads a whole mail and counts its files, or says why it does not parse.
func countFiles(raw []byte) (int, error) {
	if err := checkNesting(raw); err != nil {
		return 0, err
	}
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

// failed sets aside a message Libredi cannot take (toErrorMailbox), and says so.
func (p *Poller) failed(client *imapclient.Client, uids imap.UIDSet) error {
	err := p.toErrorMailbox(client, uids)
	if err == nil && p.SetAside != nil {
		p.SetAside()
	}
	return err
}

// toErrorMailbox moves a message to the error mailbox, where a person sees it, or marks it as seen
// when there is none.
func (p *Poller) toErrorMailbox(client *imapclient.Client, uids imap.UIDSet) error {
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

// Run polls every interval until ctx is done: one poll an interval for all the replicas of a
// database, whichever does it (lease.Held.Rest). Polls that are another replica's are silent;
// other errors go to onError, which may be nil. A login refused for its
// credentials stops Run after reporting it, or with RefusedPause makes every replica wait that long;
// after other login failures in a row, Run waits
// longer each time (loginBackoff).
func (p *Poller) Run(ctx context.Context, interval time.Duration, onError func(error)) error {
	return lease.Every(ctx, p.Leases, p.leaseKey(), p.Owner, interval, func(ctx context.Context) (time.Duration, error) {
		_, wait, err := p.pollOnce(ctx, interval)
		if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil && onError != nil {
			onError(err)
		}
		if p.RefusedPause > 0 {
			err = retry.NotPermanent(err)
		}
		return wait, err
	})
}

// errConnectionLost ends a session whose connection failed in the middle of a message, which stays
// unseen for the next poll.
var errConnectionLost = errors.New("connection lost in the middle of the message: left for the next poll")

// errConnectionCut ends a session whose connection was closed in the middle of a message.
var errConnectionCut = errors.New("connection closed in the middle of a message over its limit: to the error mailbox through the next connection")
