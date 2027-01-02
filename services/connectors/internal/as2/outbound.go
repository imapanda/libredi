package as2

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// Delivery is a file to send.
type Delivery struct {
	// Key names the delivery, the same at every attempt: 32 hexadecimal digits at least, of which the
	// gateway makes the Message-ID.
	Key      string
	FileName string
	Open     func(ctx context.Context) (io.ReadCloser, error)
}

// Receipt is what the partner answered to a message it took: the proof of the delivery.
type Receipt struct {
	// MessageID is the AS2 Message-ID, which the partner has in its own log.
	MessageID   string    `json:"messageId"`
	Disposition string    `json:"disposition"`
	MIC         string    `json:"mic"`
	At          time.Time `json:"at"`
}

// Errors of a delivery. What the partner wrote never goes in their text.
var (
	// ErrNotReady: the endpoint cannot send yet, for want of a certificate for instance.
	ErrNotReady = errors.New("as2: the endpoint is not ready")
	// ErrRefused: the partner answered that it did not take the message.
	ErrRefused = errors.New("as2: the partner refused the message")
	// ErrReceipt: the partner's receipt does not count.
	ErrReceipt = errors.New("as2: the partner's receipt does not count")
	// ErrNoReceipt: none came in time.
	ErrNoReceipt = errors.New("as2: no receipt came")
	// ErrInterrupted: the gateway stopped while it sent, or has not taken the file.
	ErrInterrupted = errors.New("as2: the gateway did not finish the delivery")
	// ErrAnswer: the partner's server answered with an HTTP error.
	ErrAnswer = errors.New("as2: the partner's server answered with an error")
	// ErrUntrusted: the partner's server has a certificate that is not trusted.
	ErrUntrusted = errors.New("as2: the certificate of the partner's server is not trusted")
	// ErrUnreachable: nothing answers.
	ErrUnreachable = errors.New("as2: the partner could not be reached")
)

const (
	// firstLook is when a delivery handed over is looked at again: the gateway takes a file within two
	// seconds, and most partners answer at once.
	firstLook = 3 * time.Second
	// lookAtMost bounds the wait between two looks.
	lookAtMost = time.Minute
	// DefaultGatewayWait is how long a file may stay in the outbox while the gateway takes no other one of
	// the same endpoint, before the attempt fails: the gateway is down, or has not been given the endpoint.
	// Behind the files of a partner that is slow to answer, a file waits its turn.
	DefaultGatewayWait = 15 * time.Minute
	// mostWait ends the attempt all the same: a file that others pass for so long is not waiting for a turn.
	mostWait = 6 * time.Hour
	// DefaultMostWaiting is how many files of an endpoint are in the outbox: what it takes for the gateway never
	// to run out of them, and no more. The queue holds the others, and survives better.
	DefaultMostWaiting = 500
	// fullLook is when a delivery that found the outbox full tries again.
	fullLook = 30 * time.Second
	// DefaultReceiptWait is how long a message handed over may go without an outcome. The gateway
	// gives up after an hour without an asynchronous receipt (AS2_RECEIPT_WAIT_SECONDS) and says so;
	// this is for a gateway that says nothing.
	DefaultReceiptWait = 90 * time.Minute
)

// outcome is the file the gateway writes for each delivery (OutcomeModule).
type outcome struct {
	Outcome     string    `json:"outcome"` // delivered, failed, interrupted, or empty while it lasts
	Step        string    `json:"step"`    // empty until the gateway began to send
	MessageID   string    `json:"messageId"`
	At          time.Time `json:"at"`
	Disposition string    `json:"disposition"`
	MIC         string    `json:"mic"`
	Problem     string    `json:"receiptProblem"`
	// Detail is the cause in the gateway's words, which may quote the partner's.
	Detail string `json:"detail"`
}

// Outbox hands deliveries to the gateway.
type Outbox struct {
	Folders Folders
	// GatewayWait, ReceiptWait and MostWaiting replace the defaults when set.
	GatewayWait time.Duration
	ReceiptWait time.Duration
	MostWaiting int
	Now         func() time.Time
}

func (o *Outbox) now() time.Time {
	if o.Now != nil {
		return o.Now()
	}
	return time.Now()
}

var deliveryKey = regexp.MustCompile(`^[0-9a-f]{32,}$`)

// Deliver moves a delivery one step further: it hands the file to the gateway, or reads what became
// of it. It never waits for the partner. While the gateway has the message it returns jobs.ErrBusy
// with the time of the next look, which does not count as an attempt; then the receipt, or why it
// failed. An attempt that failed leaves nothing, so that the next one hands the file over again, under
// the same Message-ID: a partner that had taken it knows it by that.
//
// A delivery done is done for good: its outcome stays (the janitor removes it after weeks), so that a
// replica that stops before it says so to the queue does not send the file twice.
func (o *Outbox) Deliver(ctx context.Context, e Endpoint, d Delivery) (*Receipt, error) {
	if !deliveryKey.MatchString(d.Key) {
		return nil, retry.Permanent(errors.New("as2: the delivery has no key"))
	}
	id := d.Key[:32]
	file := o.Folders.outcome(id)
	waiting := filepath.Join(o.Folders.outbox(e.ID), id+"|"+d.FileName)

	text, err := readSmall(file)
	switch {
	case err == nil:
		var got outcome
		if err := json.Unmarshal(text, &got); err != nil {
			return nil, fmt.Errorf("as2: the outcome of the delivery cannot be read: %w", err)
		}
		if got.At.IsZero() { // just taken: no step has given it a time yet
			if info, err := os.Stat(file); err == nil {
				got.At = info.ModTime()
			}
		}
		o.worked(e.ID, got.At)
		return o.settle(id, file, got)
	case !errors.Is(err, fs.ErrNotExist):
		return nil, err
	}

	info, err := os.Stat(waiting)
	switch {
	case err == nil: // the gateway has not taken it yet
		waited := o.now().Sub(info.ModTime())
		since := waited
		if last := lastProgress(o.Folders, e.ID); last.After(info.ModTime()) {
			since = o.now().Sub(last)
		}
		if since < orDefault(o.GatewayWait, DefaultGatewayWait) && waited < mostWait {
			return nil, busy(waited)
		}
		// Taken back before the attempt fails. The gateway moves a file to take it: one of the two gets it.
		if err := os.Remove(waiting); errors.Is(err, fs.ErrNotExist) {
			return nil, busy(0)
		} else if err != nil {
			return nil, err
		}
		return nil, errors.Join(fmt.Errorf("%w: it has not taken the file", ErrInterrupted), remove(o.mark(id)))
	case !errors.Is(err, fs.ErrNotExist):
		return nil, err
	}
	if full, err := o.full(e.ID); err != nil {
		return nil, err
	} else if full {
		return nil, retry.After(fmt.Errorf("%w: the gateway has enough files of this endpoint", jobs.ErrBusy), fullLook)
	}
	// Before anything else, and for one replica only: a queue gives a job again when the first replica
	// takes too long, to open the file from the archive for instance.
	if claimed, err := o.claim(id); err != nil {
		return nil, err
	} else if !claimed {
		return nil, busy(0) // between the outbox and the gateway's first word, or another replica's
	}
	err = o.handOver(ctx, e, id, d)
	if errors.Is(err, errUnsynced) || errors.Is(err, fs.ErrExist) {
		return nil, busy(0) // the gateway sees it: it is handed over
	}
	if err != nil { // nothing was handed over: the next attempt starts from the beginning
		return nil, errors.Join(err, remove(o.mark(id)))
	}
	return nil, busy(0)
}

func (o *Outbox) handOver(ctx context.Context, e Endpoint, id string, d Delivery) error {
	body, err := d.Open(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = body.Close() }()
	// Opening it may have taken so long that another replica took over, and the gateway has its file.
	if _, err := os.Stat(o.Folders.outcome(id)); err == nil {
		return fs.ErrExist
	}
	if err := remove(filepath.Join(o.Folders.relayed(), id)); err != nil {
		return err
	}
	if err := makeFolder(filepath.Dir(o.Folders.outbox(e.ID))); err != nil {
		return err
	}
	return publishNew(o.Folders.outbox(e.ID), id+"|"+d.FileName, contextReader{ctx, body})
}

// full reports whether the gateway has enough files of an endpoint to go on with. Replicas that look at the
// same moment may pass the bound by one each.
func (o *Outbox) full(endpointID string) (bool, error) {
	entries, err := os.ReadDir(o.Folders.outbox(endpointID))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return len(entries) >= cmp.Or(o.MostWaiting, DefaultMostWaiting), err
}

// worked notes that the gateway worked on a file of an endpoint, for every replica. At best: without it, a
// file waits for no more than GatewayWait.
func (o *Outbox) worked(endpointID string, at time.Time) {
	if now := o.now(); at.After(now) {
		at = now
	}
	if !at.After(lastProgress(o.Folders, endpointID)) {
		return
	}
	name := o.Folders.progress(endpointID)
	if f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600); err == nil {
		_ = f.Close()
		_ = os.Chtimes(name, at, at)
	}
}

// lastProgress is the last time the gateway is known to have worked on a file of an endpoint.
func lastProgress(folders Folders, endpointID string) time.Time {
	info, err := os.Lstat(folders.progress(endpointID))
	if err != nil {
		return time.Time{}
	}
	return info.ModTime()
}

// Knows reports whether a delivery is under way, or over and not read yet: it then goes on to its end,
// also when its endpoint was switched off or lost its certificate meanwhile.
func (o *Outbox) Knows(key string) bool {
	if !deliveryKey.MatchString(key) {
		return false
	}
	for _, name := range []string{o.Folders.outcome(key[:32]), o.mark(key[:32])} {
		if _, err := os.Stat(name); err == nil {
			return true
		}
	}
	return false
}

// takenFor is how long a delivery may have been handed over without a word of the gateway: it writes its
// first one before it moves the file, so this is for a replica that stopped between its mark and the file.
const takenFor = 10 * time.Minute

func (o *Outbox) mark(id string) string { return filepath.Join(o.Folders.outcomes(), id+".handed") }

// claim marks a delivery as handed over. False when it is already, by this replica a moment ago or by
// another one: of those that try at once, one gets it.
func (o *Outbox) claim(id string) (bool, error) {
	if err := makeFolder(o.Folders.outcomes()); err != nil {
		return false, err
	}
	create := func() (bool, error) {
		f, err := os.OpenFile(o.mark(id), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, fs.ErrExist) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return true, f.Close()
	}
	if claimed, err := create(); claimed || err != nil {
		return claimed, err
	}
	fresh := func(name string) (bool, error) {
		info, err := os.Stat(name)
		if err != nil {
			return false, err
		}
		return o.now().Sub(info.ModTime()) < takenFor, nil
	}
	if young, err := fresh(o.mark(id)); errors.Is(err, fs.ErrNotExist) {
		return false, nil // the other one is done with it, or gave up: at the next look
	} else if err != nil || young {
		return false, err
	}
	// An old one: whoever renames it has it, and looks again, as it may have been replaced meanwhile.
	old := filepath.Join(o.Folders.outcomes(), "."+randomName())
	if err := os.Rename(o.mark(id), old); errors.Is(err, fs.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	defer func() { _ = os.Remove(old) }()
	if young, err := fresh(old); err != nil || young {
		_ = os.Link(old, o.mark(id)) // not ours to take
		return false, err
	}
	return create()
}

// settle reads an outcome.
func (o *Outbox) settle(id, file string, got outcome) (*Receipt, error) {
	switch got.Outcome {
	case "delivered":
		_ = remove(o.mark(id))
		return &Receipt{MessageID: got.MessageID, Disposition: got.Disposition, MIC: got.MIC, At: got.At}, nil
	case "":
		waited := o.now().Sub(got.At)
		if waited < orDefault(o.ReceiptWait, DefaultReceiptWait) {
			return nil, busy(waited)
		}
		got.Outcome = "interrupted"
	}
	reason := o.reason(id, got)
	// The attempt is over: nothing of it stays, and the next one starts from the archive.
	for _, name := range []string{file, o.mark(id), filepath.Join(o.Folders.relayed(), id)} {
		if err := remove(name); err != nil {
			return nil, err
		}
	}
	return nil, reason
}

// Reasons a partner gives for a refusal (RFC 4130, section 7.4.3, and the ones in use), and whether the
// same message would be refused again.
var refusals = map[string]bool{
	"authentication-failed":         true,
	"integrity-check-failed":        true,
	"decryption-failed":             true,
	"decompression-failed":          true,
	"insufficient-message-security": true,
	"signed-message-required":       true,
	"unsupported format":            true,
	"unsupported mic-algorithms":    true,
	"sender-equals-receiver":        true,
	"unknown-trading-relationship":  true,
	"unknown-trading-partner":       true,
	"unexpected-processing-error":   false,
	"duplicate-document":            false,
	"duplicate-filename":            false,
}

// reason says why a delivery failed, from what the gateway, the receipt and the relay say.
func (o *Outbox) reason(id string, got outcome) error {
	if got.Outcome == "interrupted" {
		return fmt.Errorf("%w: it stopped while it sent the message", ErrInterrupted)
	}
	if got.Problem != "" {
		return fmt.Errorf("%w: %s", ErrReceipt, got.Problem) // the gateway's own words
	}
	if word, negative := negative(got.Disposition); negative {
		forGood, known := refusals[word]
		if !known {
			word = "a reason of its own"
		}
		err := fmt.Errorf("%w: %s", ErrRefused, word)
		if forGood {
			return retry.Permanent(err)
		}
		return err
	}
	if got.Disposition != "" {
		return fmt.Errorf("%w: its MIC is not the one of the message", ErrReceipt)
	}
	if text, err := readSmall(filepath.Join(o.Folders.relayed(), id)); err == nil {
		switch word := strings.TrimSpace(string(text)); {
		case word == relayForbidden:
			return retry.Permanent(egress.ErrForbidden)
		case word == relayUnknown:
			return fmt.Errorf("%w: it was switched off while the message was on its way", ErrNotReady)
		case strings.HasPrefix(word, relayAnswered):
			return fmt.Errorf("%w (%s)", ErrAnswer, word)
		case word == relayUntrusted:
			return ErrUntrusted
		case word == relayUnreachable:
			return ErrUnreachable
		}
	}
	if got.Step == "" { // it never began: no partner for the endpoint, or no address
		return fmt.Errorf("%w: %s", ErrNotReady, got.Detail)
	}
	if got.Step == "msg_sent_mdn_processing_error" {
		return fmt.Errorf("%w: it cannot be read, or its signature is not the partner's", ErrReceipt)
	}
	return ErrNoReceipt
}

// negative reads a disposition ("automatic-action/MDN-sent-automatically; processed/error:
// decryption-failed"): its reason, and whether it says that the message was not taken. A warning
// is a message taken.
func negative(disposition string) (reason string, refused bool) {
	_, status, _ := strings.Cut(strings.ToLower(disposition), ";")
	status, reason, _ = strings.Cut(status, ":")
	status, modifier, _ := strings.Cut(strings.TrimSpace(status), "/")
	refused = status != "" && (status != "processed" || (modifier != "" && !strings.HasPrefix(modifier, "warning")))
	return strings.TrimSpace(reason), refused
}

// busy gives the delivery back until the next look: soon at first, then after a tenth of the time it
// has waited.
func busy(waited time.Duration) error {
	return retry.After(fmt.Errorf("%w: the gateway has the message", jobs.ErrBusy), min(max(firstLook, waited/10), lookAtMost))
}

func orDefault(d, byDefault time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return byDefault
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (c contextReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}
