package email

import (
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"mime"
	"net"
	netmail "net/mail"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message/mail"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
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
	// AuthServID is NoAuthServID for a server that writes none. Otherwise it is the authserv-id the
	// receiving mail server writes at the start of its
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

// port is the port of the mail server, or the usual one of its protocol.
func (c IMAPConfig) port() int {
	if c.Port != 0 {
		return c.Port
	}
	return map[string]int{"": 993, TLSImplicit: 993, TLSStartTLS: 143, TLSNone: 143}[c.TLS]
}

// Source names the mailbox: two endpoints with one Source read the same messages, whatever port they use.
// Two names of one server, or two accounts that open one mailbox, are not seen as such.
func (c IMAPConfig) Source() string {
	mailbox := c.Mailbox
	if mailbox == "" || strings.EqualFold(mailbox, "INBOX") {
		mailbox = "INBOX"
	}
	return fmt.Sprintf("%s %q %q", strings.TrimSuffix(strings.ToLower(c.Host), "."), strings.ToLower(c.User), mailbox)
}

// SharesSenders says whether the mail of a sender could be taken by both, and gives it, as allowedSenders
// writes it: the same address or domain, or one under the other's domain. Whoever owns a domain answers for
// the mail of all that is under it (DMARC, DKIM), so two partners would not be told apart.
func (c IMAPConfig) SharesSenders(other IMAPConfig) (string, bool) {
	under := func(a, b string) bool { // a is b, or b is a domain that covers a
		domain, ok := strings.CutPrefix(b, "@")
		return a == b || ok && domain != "" && (strings.HasSuffix(a, b) || strings.HasSuffix(a, "."+domain))
	}
	for _, a := range c.AllowedSenders {
		for _, b := range other.AllowedSenders {
			a, b := strings.ToLower(strings.TrimSpace(a)), strings.ToLower(strings.TrimSpace(b))
			switch {
			case under(a, b):
				return a, true
			case under(b, a):
				return b, true
			}
		}
	}
	return "", false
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

// ReasonNoSender is the reason of a mail without an address in its From header that can be read.
const ReasonNoSender = "no_sender"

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
	// MaxFile is the largest file the Archive takes, so that a mail with a larger one leaves nothing
	// in it; zero when there is no such limit.
	MaxFile int64
	// Others are the allowedSenders of the other endpoints on this mailbox: their messages are left as
	// they are, for them.
	Others []string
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
	// SetAside, when set, is told of each message of an allowed sender that holds no file to take (none,
	// too many, or not a mail that can be read) or a file refused for good, once it is in the error
	// mailbox.
	SetAside func()
	// LetIn, when set, is told of each mail of an allowed sender that came with an Authentication-Results
	// header of our mail server's own id, which that server should have removed. The mail is checked as any.
	LetIn func()
	// RefusedPause, when set, is how long every replica leaves the mailbox alone once it refused the login, or
	// this poller for another reason that trying again could make worse: Run goes on after it, where it
	// ends without.
	RefusedPause time.Duration
	// Polled, when set, is told of each poll that went through every unseen message, or that started on
	// messages for as long as it may, clean when none failed. Not of one that stopped on the way: the
	// server or the intake no longer answered.
	Polled   func(clean bool)
	Leases   lease.Leaser
	Owner    string
	password string
	tokens   *tokens // instead of the password, with OAuth2

	// What is remembered of messages from one poll to the next, by their UIDs, which hold while the
	// mailbox keeps its UIDVALIDITY. PollOnce is not called concurrently (Run calls it in turn).
	//
	// cut are the messages whose reading stopped early, by the connection closed: they go to the error
	// mailbox through the next connection, before anything of them is read. failures counts the polls
	// that left a message in the mailbox: the others go before it. Each replica learns them by itself,
	// which costs a message that always fails one try ahead of its turn.
	// theirs are the messages of Others.
	cut      []imap.UID
	failures map[imap.UID]int
	theirs   map[imap.UID]bool
	validity uint32
	pollFor  time.Duration // how long a poll starts on new messages; the constant when zero
	// The logins refused in a row, for other reasons than their credentials.
	failedLogins int
}

const (
	// pollFor is how long a poll takes new messages: a mailbox with more than fits goes on at the next
	// one, which is no failure. pollLimit cuts a poll that hangs on a message.
	pollFor   = 9 * time.Minute
	pollLimit = 10 * time.Minute
	// maxLeftInARow is how many messages in a row a poll tries without being able to hand one over: what
	// is behind the mailbox is then at fault, not the messages, and a mailbox may hold thousands.
	maxLeftInARow = 3
	// maxErrors is how many errors of messages a poll reports one by one.
	maxErrors = 20
)

// NewPoller validates the configuration and reads the password once.
func NewPoller(endpoint string, c IMAPConfig, getenv func(string) string) (*Poller, error) {
	if err := errors.Join(c.Validate(), c.SenderCheck()); err != nil {
		return nil, err
	}
	p := &Poller{Endpoint: endpoint, Config: c}
	if c.OAuth2 != nil {
		var err error
		p.tokens, err = newTokens(*c.OAuth2, getenv)
		return p, err
	}
	pw, err := c.Password.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	p.password = string(pw)
	return p, nil
}

// login gives the server the password, or the token. A token refused is not kept: another is asked for at
// the next poll. No account is locked by one, and the next may be good: such a mailbox is tried again, less
// and less often (loginBackoff), while every poll says what is wrong.
func (p *Poller) login(client *imapclient.Client, token string) error {
	host := p.Config.Host
	if p.tokens == nil {
		if err := client.Login(p.Config.User, p.password).Wait(); err != nil {
			return loginError(host, err)
		}
		return nil
	}
	err := client.Authenticate(xoauth2{p.Config.User, token})
	if err == nil {
		return nil
	}
	if errors.As(err, new(*imap.Error)) {
		p.tokens.forget(token)
	}
	return loginFailed{fmt.Errorf("imap %s: login: %w", host, err)}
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
		ctx, cancel := context.WithTimeout(ctx, pollLimit)
		defer cancel()
		err := obs.Caught(func() (err error) { got, err = p.poll(ctx, h); return err })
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
//
// What the server may send is limited (replies): each command says how much before it goes.
func (p *Poller) dial(ctx context.Context) (*imapclient.Client, *replies.Conn, error) {
	c := p.Config
	tlsConfig, err := c.tlsConfig()
	if err != nil {
		return nil, nil, err
	}
	raw, err := dialIdle(ctx, net.JoinHostPort(c.Host, strconv.Itoa(c.port())), c.timeout())
	if err != nil {
		return nil, nil, err
	}
	conn := replies.Limit(raw, replies.Reply)
	options := &imapclient.Options{TLSConfig: tlsConfig}
	switch c.TLS {
	case "", TLSImplicit:
		// Here, and not in the client, where a refused certificate can end as a closed connection.
		secured := tls.Client(conn, tlsConfig)
		if err := secured.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, nil, err
		}
		return imapclient.New(secured, options), conn, nil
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

// maxReconnects bounds the connections a poll opens again: after it closed one in the middle of a
// message, which was read up to its limit, or after one dropped.
const maxReconnects = 8

// problems are the errors of a poll, the first maxErrors of them one by one.
type problems struct {
	errs []error
	more int
}

func (e *problems) add(err error) {
	switch {
	case err == nil:
	case len(e.errs) < maxErrors:
		e.errs = append(e.errs, err)
	default:
		e.more++
	}
}

// joined are all the errors, with last, which ended the poll and is always said.
func (e *problems) joined(last error) error {
	errs := e.errs
	if e.more > 0 {
		errs = append(slices.Clone(errs), fmt.Errorf("and %d more messages with an error", e.more))
	}
	return errors.Join(append(slices.Clone(errs), last)...)
}

// poll processes the unseen messages. When a message whose reading stops early closes the
// connection, or the connection drops, the poll goes on through a new one: such messages do not hold
// the others back for a poll each.
func (p *Poller) poll(ctx context.Context, h *lease.Held) ([]Received, error) {
	run := &pollRun{held: h, tried: map[imap.UID]bool{}, until: time.Now().Add(cmp.Or(p.pollFor, pollFor))}
	for reconnects := 0; ; reconnects++ {
		again, err := p.session(ctx, run)
		if !again || reconnects >= maxReconnects || ctx.Err() != nil {
			if p.Polled != nil && run.through {
				p.Polled(len(run.problems.errs) == 0)
			}
			return run.got, run.problems.joined(err)
		}
		run.problems.add(err)
	}
}

// pollRun is one poll, through all its connections.
type pollRun struct {
	held     *lease.Held
	tried    map[imap.UID]bool // processed in this poll, whatever came of it
	until    time.Time         // no message is started after
	got      []Received
	problems problems
	left     int  // messages in a row left in the mailbox
	loggedIn bool // the server took the password in this poll
	through  bool // nothing stopped the poll on its way
}

// session processes, through one connection, the unseen messages not tried yet. again is true when
// the connection ended before they did, and the poll may go on through another.
func (p *Poller) session(ctx context.Context, run *pollRun) (again bool, err error) {
	c := p.Config
	token := ""
	if p.tokens != nil { // before the connection, which would wait for it
		token, _, err = p.tokens.get(ctx)
		if ctx.Err() != nil { // the end of the poll, and no refusal
			return false, fmt.Errorf("imap %s: a token: %w", c.Host, ctx.Err())
		}
		if err != nil {
			return false, loginFailed{fmt.Errorf("imap %s: login: %w", c.Host, err)}
		}
	}
	client, conn, err := p.dial(ctx)
	if err != nil {
		return false, fmt.Errorf("imap %s: connect: %w", c.Host, err)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close(); _ = client.Close() })
	defer func() {
		if !stop() {
			return
		}
		if !again {
			conn.Allow(replies.Reply)
			_ = client.Logout().Wait()
		}
		_ = conn.Close()
		_ = client.Close()
	}()
	if err := p.login(client, token); err != nil {
		if !errors.As(err, new(*imap.Error)) {
			_ = conn.Close() // the login did not end: the server would take the LOGOUT for its next line
		}
		if run.loggedIn {
			// The password is good: the server has enough of our connections.
			return false, loginFailed{fmt.Errorf("again, in the same poll: %w", retry.NotPermanent(err))}
		}
		return false, err
	}
	run.loggedIn = true
	mailbox := c.Mailbox
	if mailbox == "" {
		mailbox = "INBOX"
	}
	conn.Allow(replies.Reply)
	selected, err := client.Select(mailbox, nil).Wait()
	if err != nil {
		return false, fmt.Errorf("imap %s: select %s: %w", c.Host, mailbox, err)
	}
	if selected.UIDValidity != p.validity {
		p.cut, p.failures, p.theirs, p.validity = nil, nil, nil, selected.UIDValidity
		clear(run.tried) // the UIDs name other messages now
	}
	conn.Allow(replies.Listing)
	search, err := client.UIDSearch(&imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, nil).Wait()
	if err != nil {
		return false, fmt.Errorf("imap %s: search: %w", c.Host, err)
	}
	for _, uid := range p.order(search.AllUIDs()) {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		if run.tried[uid] && !slices.Contains(p.cut, uid) {
			continue // a message cut in this poll is tried again: to be moved
		}
		if time.Now().After(run.until) {
			break // the others at the next poll
		}
		run.tried[uid] = true
		left := true // also after a bug
		err := obs.Caught(func() (err error) { left, err = p.process(ctx, run, client, conn, uid); return err })
		bug := errors.As(err, new(*obs.PanicError))
		if bug {
			// Nobody knows what the connection was in the middle of: the others are taken through a new
			// one, and before this one at the next poll.
			_ = conn.Close()
			_ = client.Close()
		}
		_, later := retry.AfterOf(err)
		if err != nil {
			err = fmt.Errorf("imap %s: message %d: %w", c.Host, uid, retry.NotPermanent(err))
		}
		var unmoved moveError
		ended := bug || gone(client) || errors.As(err, new(connectionError)) || errors.Is(err, errConnectionCut)
		if !left {
			delete(p.failures, uid)
			run.left = 0
		} else if !errors.Is(err, errConnectionCut) {
			if p.failures == nil {
				p.failures = map[imap.UID]int{}
			}
			p.failures[uid]++
			// A mailbox to move messages to that is missing or full holds none of the others back.
			if !ended && err != nil && !errors.As(err, &unmoved) {
				run.left++
			}
		}
		switch {
		case later:
			// The intake asked to wait (a partner's quota), or the archive cannot keep files: no other
			// message before the next poll.
			return false, err
		case ended:
			return true, err
		case run.left >= maxLeftInARow:
			return false, errors.Join(err, fmt.Errorf("imap %s: %d messages in a row could not be read or handed over: the others wait for the next poll", c.Host, run.left))
		}
		run.problems.add(err)
	}
	run.through = true
	return false, nil
}

// gone reports whether the connection of a client ended.
func gone(client *imapclient.Client) bool {
	select {
	case <-client.Closed():
		return true
	default:
		return false
	}
}

// order sorts the unseen messages in place, without those of other endpoints: the ones cut before, which only have to be moved; then
// the others, oldest first; then those that earlier polls had to leave, the least often left first, so
// that a message that fails every time holds none back. What is remembered of the rest is forgotten.
func (p *Poller) order(unseen []imap.UID) []imap.UID {
	there := make(map[imap.UID]bool, len(unseen))
	for _, uid := range unseen {
		there[uid] = true
	}
	p.cut = slices.DeleteFunc(p.cut, func(uid imap.UID) bool { return !there[uid] })
	maps.DeleteFunc(p.failures, func(uid imap.UID, _ int) bool { return !there[uid] })
	maps.DeleteFunc(p.theirs, func(uid imap.UID, _ bool) bool { return !there[uid] })
	unseen = slices.DeleteFunc(unseen, func(uid imap.UID) bool { return p.theirs[uid] })
	rank := func(uid imap.UID) int {
		if slices.Contains(p.cut, uid) {
			return -1
		}
		return p.failures[uid]
	}
	slices.SortFunc(unseen, func(a, b imap.UID) int { return cmp.Or(cmp.Compare(rank(a), rank(b)), cmp.Compare(a, b)) })
	return unseen
}

// process handles one message: it hands its files over, then flags or moves it. left is true when the
// message stays in the mailbox, for a later poll.
func (p *Poller) process(ctx context.Context, run *pollRun, client *imapclient.Client, conn *replies.Conn, uid imap.UID) (left bool, err error) {
	limit := p.Config.MaxMessageSize
	if limit <= 0 {
		limit = 25 << 20
	}
	uids := imap.UIDSetNum(uid)
	// The message goes to the error mailbox, or stays when the server does not move it.
	refuseBy := func(move func(*imapclient.Client, imap.UIDSet) error) func(error) (bool, error) {
		return func(why error) (bool, error) {
			conn.Allow(replies.Reply)
			err := moved(move(client, uids), p.Config.ErrorMailbox)
			return err != nil, errors.Join(why, err)
		}
	}
	refuse := refuseBy(p.failed)
	// The same for a message that may be a stranger's: no file of a partner is set aside.
	refuseSender := refuseBy(p.toErrorMailbox)
	// The same for a message that is done with.
	finish := func() (bool, error) {
		conn.Allow(replies.Reply)
		err := moved(p.done(client, uids), p.Config.MoveTo)
		return err != nil, err
	}
	// A message that the search gave and that is not there was moved by someone. At another poll, it is
	// one that this server does not give as it should, which would go unsaid for ever.
	vanished := func() (bool, error) {
		if p.failures[uid] > 0 {
			return true, errors.New("the server lists the message, and does not give it when asked")
		}
		return true, nil
	}
	if i := slices.Index(p.cut, uid); i >= 0 {
		// Reported when its reading stopped. It stays on the list until it is moved.
		left, err := refuse(nil)
		if !left {
			p.cut = slices.Delete(p.cut, i, i+1)
		}
		return left, err
	}
	// Closes the connection in the middle of an answer that is not read to its end: what the client
	// still waits for ends at once, and the next connection moves the message before reading anything
	// of it.
	cut := func(why error) (bool, error) {
		_ = conn.Close()
		_ = client.Close()
		p.cut = append(p.cut, uid)
		return true, fmt.Errorf("%w: %w", errConnectionCut, why)
	}
	conn.Allow(replies.Reply + maxMailHeader)
	head, err := fetchHead(client, conn, uids)
	switch {
	case errors.Is(err, errVanished):
		return vanished()
	case errors.Is(err, replies.ErrTooLong), err != nil && conn.Exceeded():
		return cut(err)
	case err != nil:
		return true, fmt.Errorf("fetch the header: %w", ofConnection(err))
	}
	header, headerErr := readHeader(head.raw)
	from, single := p.sender(header)
	messageID := messageIDOf(header)
	switch {
	case !Allowed(from, p.Config.AllowedSenders) && p.isTheirs(header):
		// Left unseen, and not looked at again: the other endpoint takes it, or says why not.
		if p.theirs == nil {
			p.theirs = map[imap.UID]bool{}
		}
		p.theirs[uid] = true
		return false, nil
	case headerErr != nil && from == "":
		return refuseSender(headerErr)
	case headerErr != nil && Allowed(from, p.Config.AllowedSenders):
		return refuse(headerErr)
	case from == "":
		// Not as one from someone else, which is done with: a person looks at who sent it.
		p.rejected(Refusal{Code: RefusedSender, Reason: ReasonNoSender, MessageID: messageID})
		return refuseSender(nil)
	case !Allowed(from, p.Config.AllowedSenders):
		p.rejected(Refusal{Code: RefusedSender, From: from, MessageID: messageID})
		return finish()
	case head.size > limit:
		p.tooLarge("message", head.size)
		return refuse(fmt.Errorf("message of %d bytes over the %d limit", head.size, limit))
	}
	if p.LetIn != nil && p.Config.Authentication() != AuthNone && letIn(fieldsOf(header), p.Config.AuthServID) {
		p.LetIn()
	}
	// Before the body, which may be large, is asked for.
	if ok, why := p.authenticated(header, from, single); !ok {
		p.rejected(Refusal{Code: RefusedAuthentication, Reason: why, From: from, MessageID: messageID})
		return refuseSender(nil)
	}
	mailID := messageID
	if mailID == "" {
		mailID = fmt.Sprintf("uid:%d:%d", p.validity, uid)
	}

	// The message is read to its end, its files into nothing, before any goes to the archive: a mail
	// that does not parse, holds no file, too many, or one that is too large, leaves none there, where
	// nobody would count it. A small message is held for the second reading, and a large one asked for
	// twice. Neither is read past the limit: the server's RFC822.SIZE is its own word.
	read := p.reader(ctx, client, conn, uids, limit, func(again mail.Header) error {
		// What was checked is the header given first: the message that comes must be as good.
		if address, single := p.sender(again); address == from {
			if ok, _ := p.authenticated(again, address, single); ok {
				return nil
			}
		}
		return unreadable{"MAIL_CHANGED", "the server gives another header with the message than without it"}
	})
	files, count, err := read(archive.Limit(nowhere{}, cmp.Or(p.MaxFile, math.MaxInt64)))
	if err == nil && count > 0 && count <= maxFilesPerMail {
		files, count, err = read(p.Archive)
	}
	where := "marked as seen"
	if p.Config.ErrorMailbox != "" {
		where = "moved to " + p.Config.ErrorMailbox
	}
	var large tooLargeFile
	var broken connectionError
	var answer *imap.Error
	switch {
	case errors.Is(err, errVanished):
		return vanished()
	case errors.As(err, &broken) && (errors.Is(err, archive.ErrTooLarge) || conn.Exceeded()):
		p.tooLarge("message", limit+1)
		return cut(fmt.Errorf("%w: message over the %d limit", archive.ErrTooLarge, limit))
	case errors.As(err, &broken), errors.As(err, &answer), errors.Is(err, errNoBody):
		return true, fmt.Errorf("fetch the message: %w", err)
	case errors.Is(err, errStore):
		return true, retry.Later(err)
	case errors.As(err, &large):
		// Over the endpoint's maximum: never to be taken, tried again at every poll otherwise.
		p.tooLarge(safeName(large.name), large.size)
		return refuse(fmt.Errorf("%w; %s", err, where))
	case err != nil:
		return refuse(fmt.Errorf("%w; %s", err, where))
	case count == 0:
		// Marked as done, a mail without a file would be consumed without a message, an error or a log.
		return refuse(fmt.Errorf("no file in the mail: no attachment, and no part with a file name or an EDI type; %s", where))
	case count > maxFilesPerMail:
		return refuse(fmt.Errorf("%d files in the mail, over the limit of %d; %s", count, maxFilesPerMail, where))
	}

	var refused []error
	// What stops a mail part-way says the files refused before it too, so that no refusal
	// goes unsaid.
	stopped := func(err error) (bool, error) { return true, errors.Join(append(slices.Clone(refused), err)...) }
	conn.Allow(replies.Reply)
	awake := p.keepAwake(client, conn)
	defer awake()
	for _, f := range files {
		r := Received{Endpoint: p.Endpoint, MessageID: messageID, MailID: mailID, From: from,
			Filename: safeName(f.name), Ref: f.ref, Size: f.size}
		if err := p.Deliver(ctx, r); err != nil {
			if errors.Is(err, ErrRefused) {
				// The other files of the mail go on; the mail goes to the error mailbox.
				refused = append(refused, refusedFile{fmt.Errorf("deliver %q: %w", brief(f.name), err)})
				continue
			}
			return stopped(fmt.Errorf("deliver %q: %w", brief(f.name), err))
		}
		run.got = append(run.got, r)
	}
	if err := run.held.Confirm(ctx); err != nil {
		return stopped(err)
	}
	awake()
	if len(refused) > 0 {
		left, err := refuse(nil)
		return left, errors.Join(append(refused, fmt.Errorf("%d of the files refused for good; %s", len(refused), where), err)...)
	}
	return finish()
}

// moveError is the server's refusal to move or flag a message that is done with, or refused.
type moveError struct{ err error }

func (m moveError) Error() string { return m.err.Error() }
func (m moveError) Unwrap() error { return m.err }

// moved says the error of a move to a mailbox, or of a flag when it is empty.
func moved(err error, to string) error {
	what := "flagged as read"
	if to != "" {
		what = fmt.Sprintf("moved to %q", to)
	}
	switch err = ofConnection(err); {
	case err == nil, errors.As(err, new(connectionError)):
		return err
	}
	return moveError{fmt.Errorf("the message could not be %s, and stays: %w", what, err)}
}

// keepAwake asks the server for nothing at regular intervals while the files of a message are handed
// over, which may take longer than either side waits for the other (#723). The function it returns
// ends that, and may be called twice.
func (p *Poller) keepAwake(client *imapclient.Client, conn *replies.Conn) func() {
	done, ended := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		ticker := time.NewTicker(p.Config.timeout() / 3)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				conn.Allow(replies.Reply)
				if client.Noop().Wait() != nil {
					return // the next command says it
				}
			}
		}
	}()
	return sync.OnceFunc(func() {
		close(done)
		<-ended
	})
}

// head is what is read of a message before its body.
type head struct {
	size int64
	raw  []byte // the header, maxMailHeader+1 bytes of it at most
}

var (
	// errVanished means the message is no longer in the mailbox: another client moved it.
	errVanished = errors.New("the message is no longer there")
	errNoBody   = errors.New("the server did not give what was asked")
)

// fetchHead reads the size and the header of a message, as far as its limit: the server cuts a longer
// one. A server that sends more than it was asked for is cut off (replies.ErrTooLong).
func fetchHead(client *imapclient.Client, conn net.Conn, uids imap.UIDSet) (head, error) {
	var h head
	section := &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, Peek: true,
		Partial: &imap.SectionPartial{Offset: 0, Size: maxMailHeader + 1}}
	fetch := client.Fetch(uids, &imap.FetchOptions{RFC822Size: true, BodySection: []*imap.FetchItemBodySection{section}})
	msg := fetch.Next()
	if msg == nil {
		return h, cmp.Or(fetch.Close(), errVanished)
	}
	for item := msg.Next(); item != nil; item = msg.Next() {
		switch item := item.(type) {
		case imapclient.FetchItemDataRFC822Size:
			h.size = item.Size
		case imapclient.FetchItemDataBodySection:
			if item.Literal == nil {
				continue
			}
			if item.Literal.Size() > maxMailHeader+1 {
				abandon(conn, fetch)
				return h, fmt.Errorf("%w: a header of %d bytes", replies.ErrTooLong, item.Literal.Size())
			}
			h.raw = make([]byte, item.Literal.Size())
			if _, err := io.ReadFull(item.Literal, h.raw); err != nil {
				broken(client, conn, fetch)
				return h, err
			}
		}
	}
	if err := fetch.Close(); err != nil {
		return h, err
	}
	if h.raw == nil {
		return h, errNoBody
	}
	return h, nil
}

// abandon closes the connection in the middle of an answer, then ends its reading, in that order: the
// client's own Close waits for the answer to be read to its end, which would never come.
func abandon(conn net.Conn, fetch *imapclient.FetchCommand) {
	_ = conn.Close()
	_ = fetch.Close()
}

// broken closes a connection that failed while a message was read from it. The client goes before the
// fetch: until its reader has stopped, closing the fetch would read what is left of the message next to
// it. (In abandon, that reader waits for a message that nobody reads: the fetch goes first.)
func broken(client *imapclient.Client, conn net.Conn, fetch *imapclient.FetchCommand) {
	_ = conn.Close()
	_ = client.Close()
	_ = fetch.Close()
}

// arriving is a message as it comes from the server. It reads nothing after the end of the message, nor
// after a failure: the client then reads the connection itself. A message cut short, which the client
// ends as it does a whole one, is a failure.
type arriving struct {
	r     io.Reader
	left  int64
	ended bool
	err   error
}

func (a *arriving) Read(b []byte) (int, error) {
	switch {
	case a.err != nil:
		return 0, a.err
	case a.ended:
		return 0, io.EOF
	}
	n, err := a.r.Read(b)
	a.left -= int64(n)
	switch {
	case errors.Is(err, io.EOF) && a.left > 0:
		a.err = io.ErrUnexpectedEOF
		return n, a.err
	case errors.Is(err, io.EOF):
		a.ended = true
	case err != nil:
		a.err = err
	}
	return n, err
}

// connectionError is an error of reading from the server, not of what was read.
type connectionError struct{ err error }

func (c connectionError) Error() string { return c.err.Error() }
func (c connectionError) Unwrap() error { return c.err }

// ofConnection marks the error of a command as the connection's, unless it is the server's answer: the
// connection then still works.
func ofConnection(err error) error {
	var answer *imap.Error
	if err == nil || errors.As(err, &answer) || errors.Is(err, errNoBody) || errors.Is(err, errVanished) {
		return err
	}
	return connectionError{err}
}

// holdUpTo is the size of the messages held in memory rather than asked for twice.
const holdUpTo = 1 << 20

// reader returns what reads a message, once or more, into an archive, once check agrees to its header.
func (p *Poller) reader(ctx context.Context, client *imapclient.Client, conn *replies.Conn, uids imap.UIDSet, limit int64, check func(mail.Header) error) func(archive.Archive) ([]file, int, error) {
	var held []byte
	return func(a archive.Archive) (files []file, count int, err error) {
		if held != nil {
			return readMail(ctx, bytes.NewReader(held), check, a)
		}
		conn.Allow(limit + limit/8 + replies.Reply) // with what TLS adds
		err = fetchBody(client, conn, uids, limit, func(r io.Reader, size int64) error {
			if size <= holdUpTo {
				raw := make([]byte, size)
				if _, err := io.ReadFull(r, raw); err != nil {
					return err
				}
				held, r = raw, bytes.NewReader(raw)
			}
			files, count, err = readMail(ctx, r, check, a)
			return err
		})
		return files, count, err
	}
}

// fetchBody asks for a whole message and gives it to read as it comes, with its size, then reads what is
// left of it. Its error is that of read, or a connectionError; or the server's answer. A message over
// the limit is read no further, and the connection closed: a connectionError with archive.ErrTooLarge.
func fetchBody(client *imapclient.Client, conn net.Conn, uids imap.UIDSet, limit int64, read func(r io.Reader, size int64) error) error {
	fetch := client.Fetch(uids, &imap.FetchOptions{BodySection: []*imap.FetchItemBodySection{{Peek: true}}})
	msg := fetch.Next()
	if msg == nil {
		return ofConnection(cmp.Or(fetch.Close(), errVanished))
	}
	var literal imap.LiteralReader
	for item := msg.Next(); item != nil; item = msg.Next() {
		if b, ok := item.(imapclient.FetchItemDataBodySection); ok {
			literal = b.Literal
			break
		}
	}
	switch {
	case literal == nil:
		return ofConnection(cmp.Or(fetch.Close(), errNoBody))
	case literal.Size() > limit:
		abandon(conn, fetch)
		return connectionError{fmt.Errorf("%w: message of %d bytes over the %d limit", archive.ErrTooLarge, literal.Size(), limit)}
	}
	source := &arriving{r: archive.AtMost(literal, limit), left: literal.Size()}
	bug := true
	defer func() {
		if bug {
			abandon(conn, fetch) // or the client waits for ever for the rest of the message to be read
		}
	}()
	err := read(source, literal.Size())
	bug = false
	if source.err == nil {
		_, _ = io.Copy(io.Discard, source) // what the parsers did not need
	}
	if source.err != nil {
		broken(client, conn, fetch)
		return connectionError{source.err}
	}
	if closeErr := fetch.Close(); closeErr != nil {
		return ofConnection(closeErr)
	}
	return err
}

// refusedFile is a file Deliver refused for good. It does not unwrap: its permanence stays the
// file's (poll strips the mark of a mail's error anyway, so that only a refused login stops the
// poller), and its code, FILE_REFUSED, is what the logs say of it.
type refusedFile struct{ err error }

func (r refusedFile) Error() string { return r.err.Error() }

// Code is the errorCode of the logs (obs.Coder).
func (r refusedFile) Code() string { return "FILE_REFUSED" }

// authenticated reports whether the sender of a mail is checked, and why not.
func (p *Poller) authenticated(h mail.Header, from string, single bool) (bool, string) {
	mode := p.Config.Authentication()
	switch {
	case !single:
		// The server's verdict and the allow-list could be about different ones.
		return false, ReasonSeveralSenders
	case mode == AuthNone:
		return true, ""
	}
	return Authenticated(fieldsOf(h), domainOf(from), p.Config.AuthServID, mode)
}

// fieldsOf are the header fields of a mail, top first.
func fieldsOf(h mail.Header) []Field {
	var fields []Field
	for f := h.Fields(); f.Next(); {
		fields = append(fields, Field{f.Key(), f.Value()})
	}
	return fields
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

// names reads the names of addresses whatever their charset: only the addresses are looked at.
var names = &mime.WordDecoder{CharsetReader: func(_ string, r io.Reader) (io.Reader, error) { return r, nil }}

// maxAddress and maxMessageID bound what is kept of a header (RFC 5321, section 4.5.3.1, and the longest
// line of RFC 5322).
const (
	maxAddress   = 320
	maxMessageID = 998
)

// sender is the address a mail says it is from: when it gives several, which single says, the first that
// is allowed, or else the first.
func (p *Poller) sender(h mail.Header) (address string, single bool) {
	all, single := senders(h)
	if i := slices.IndexFunc(all, func(a string) bool { return Allowed(a, p.Config.AllowedSenders) }); i >= 0 {
		return all[i], single
	}
	if len(all) > 0 {
		address = all[0]
	}
	return address, single
}

// isTheirs reports whether a mail gives an address that another endpoint on this mailbox takes.
func (p *Poller) isTheirs(h mail.Header) bool {
	all, _ := senders(h)
	return slices.ContainsFunc(all, func(a string) bool { return Allowed(a, p.Others) })
}

// senders are the addresses of the From headers of a mail that can be read; single says whether it has
// one header, with one address.
func senders(h mail.Header) (all []string, single bool) {
	values := h.Values("From")
	total := 0
	for _, v := range values {
		list, err := (&netmail.AddressParser{WordDecoder: names}).ParseList(v)
		if err != nil {
			// A name that should be in quotes, as many programs write (Orders, North <orders@partner.example>,
			// or the address again as the name), or in no charset: the address is what ends it, in brackets.
			v = strings.TrimSpace(v)
			start := strings.IndexByte(v, '<')
			if start < 0 || strings.Count(v, "<") != 1 || strings.Index(v, ">") != len(v)-1 {
				continue
			}
			address := strings.TrimSpace(v[start+1 : len(v)-1])
			if strings.Count(address, "@") != 1 || strings.ContainsAny(address, " \t\r\n\"(),;:") {
				continue
			}
			list = []*netmail.Address{{Address: address}}
		}
		total += len(list)
		for _, a := range list {
			if len(a.Address) <= maxAddress {
				all = append(all, a.Address)
			}
		}
	}
	return all, len(values) == 1 && total == 1 && len(all) == 1
}

// messageIDOf is the Message-ID of a mail, without its brackets, or nothing when it has none that can be
// kept.
func messageIDOf(h mail.Header) string {
	id, err := h.MessageID()
	if err != nil || id == "" {
		id = strings.Trim(strings.TrimSpace(h.Get("Message-Id")), "<>")
	}
	if len(id) > maxMessageID {
		return ""
	}
	return id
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

// maxName is the longest file name kept, in bytes: what file systems take.
const maxName = 255

// safeName keeps the last path element of an attachment name, decoded, without the characters that are
// not seen (controls, direction marks, line separators), and as long as a file name may be, with its
// extension: senders choose it, and it may end up as a file name.
func safeName(name string) string {
	if decoded, err := new(mime.WordDecoder).DecodeHeader(name); err == nil {
		name = decoded
	}
	name = path.Base(strings.ReplaceAll(strings.ToValidUTF8(name, "_"), `\`, "/"))
	name = strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) {
			return -1
		}
		return r
	}, name)
	if len(name) > maxName {
		ext := path.Ext(name)
		if len(ext) > 32 {
			ext = ""
		}
		name = strings.ToValidUTF8(name[:maxName-len(ext)], "") + ext
	}
	if name == "." || name == "/" || name == ".." {
		return ""
	}
	return name
}

// brief is a text of the sender as an error may quote it.
func brief(s string) string {
	if kept := []rune(s); len(kept) > 200 {
		return string(kept[:200]) + "…"
	}
	return s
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

// errConnectionCut ends a session whose connection was closed in the middle of a message.
var errConnectionCut = errors.New("connection closed in the middle of a message over its limit: to the error mailbox through the next connection")
