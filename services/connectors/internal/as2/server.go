package as2

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Received is a message the server took.
type Received struct {
	From, To    string
	MessageID   string
	ContentType string
	Filename    string
	Body        []byte
	MIC         string
}

// Seen remembers the Message-IDs already processed, per partner. The production gateway
// keeps them in its database; MemorySeen is for the prototype and tests.
type Seen interface {
	// FirstTime records the message and reports whether it was new.
	FirstTime(ctx context.Context, from, messageID string) (bool, error)
}

// MemorySeen is a Seen in memory.
type MemorySeen struct {
	mu   sync.Mutex
	seen map[string]bool
}

// FirstTime implements Seen.
func (m *MemorySeen) FirstTime(_ context.Context, from, messageID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.seen == nil {
		m.seen = map[string]bool{}
	}
	key := from + "\x00" + messageID
	if m.seen[key] {
		return false, nil
	}
	m.seen[key] = true
	return true, nil
}

// Server receives AS2 messages over HTTP and answers each with a synchronous MDN, signed
// when the sender asks for it.
type Server struct {
	Self     Station
	Partners map[string]Partner // by AS2 name
	Seen     Seen
	Deliver  func(ctx context.Context, r Received) error
	MaxBody  int64 // 50 MiB when zero
	// HTTP posts asynchronous MDNs; nil means a client with a 1 minute timeout.
	HTTP *http.Client
	// AsyncRetries is how many times an asynchronous MDN is posted before giving up;
	// 5 when zero, with a doubling pause from 1 second.
	AsyncRetries int
	// OnAsyncError, when set, is told about an asynchronous MDN that could not be sent.
	OnAsyncError func(partner, messageID string, err error)

	wg sync.WaitGroup
}

// Wait waits for the asynchronous MDNs in flight, for a graceful stop.
func (s *Server) Wait() { s.wg.Wait() }

const reportingUA = "Libredi AS2 prototype"

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	from, to, id := unquote(r.Header.Get("AS2-From")), unquote(r.Header.Get("AS2-To")), r.Header.Get("Message-ID")
	partner, known := s.Partners[from]
	if !known || to != s.Self.ID || !messageIDPattern.MatchString(id) {
		// Not for us, or from a stranger: no MDN, which would only help a prober.
		http.Error(w, "unknown AS2-From or AS2-To, or no valid Message-ID", http.StatusForbidden)
		return
	}
	limit := s.MaxBody
	if limit <= 0 {
		limit = 50 << 20
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		http.Error(w, "body too large or unreadable", http.StatusRequestEntityTooLarge)
		return
	}
	mdn := MDN{OriginalMessageID: id, FinalRecipient: s.Self.ID}
	got, err := s.open(r.Header.Get("Content-Type"), body, partner)
	switch {
	case errors.Is(err, ErrDecryption):
		mdn.Disposition = failed("decryption-failed")
	case errors.Is(err, ErrAuthentication):
		mdn.Disposition = failed("authentication-failed")
	case errors.Is(err, ErrIntegrity):
		mdn.Disposition = failed("integrity-check-failed")
	case errors.Is(err, ErrInsecure):
		mdn.Disposition = failed("insufficient-message-security")
	case err != nil:
		mdn.Disposition = failed("unexpected-processing-error")
	default:
		mdn.MIC = got.MIC
		got.From, got.To, got.MessageID = from, to, id
		mdn.Disposition = s.take(r.Context(), got)
	}
	if r.Header.Get("Receipt-Delivery-Option") != "" {
		s.sendAsync(r, partner, mdn)
		w.WriteHeader(http.StatusOK) // the MDN follows in its own request
		return
	}
	s.answer(w, r, partner, mdn)
}

// sendAsync posts the MDN to the partner's configured asynchronous MDN URL, with retries,
// after the message's own request has been answered.
func (s *Server) sendAsync(r *http.Request, partner Partner, m MDN) {
	if partner.AsyncMDNURL == "" {
		if s.OnAsyncError != nil {
			s.OnAsyncError(partner.ID, m.OriginalMessageID, errors.New("as2: no asynchronous MDN URL configured for this partner"))
		}
		return
	}
	body, header := s.mdnMessage(r, partner, m)
	client := s.HTTP
	if client == nil {
		client = &http.Client{Timeout: time.Minute}
	}
	tries := s.AsyncRetries
	if tries <= 0 {
		tries = 5
	}
	s.wg.Go(func() {
		pause := time.Second
		var err error
		for attempt := 1; attempt <= tries; attempt++ {
			var req *http.Request
			if req, err = http.NewRequest(http.MethodPost, partner.AsyncMDNURL, bytes.NewReader(body)); err != nil {
				break
			}
			req.Header = header.Clone()
			var resp *http.Response
			if resp, err = client.Do(req); err == nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
				_ = resp.Body.Close()
				if resp.StatusCode/100 == 2 {
					return
				}
				err = fmt.Errorf("as2: asynchronous MDN answered %d", resp.StatusCode)
			}
			if attempt < tries {
				time.Sleep(pause)
				pause *= 2
			}
		}
		if s.OnAsyncError != nil {
			s.OnAsyncError(partner.ID, m.OriginalMessageID, err)
		}
	})
}

// mdnMessage builds the MDN body and its HTTP headers, signed when the sender asked.
func (s *Server) mdnMessage(r *http.Request, partner Partner, m MDN) ([]byte, http.Header) {
	report := m.render(reportingUA)
	body := report
	if strings.Contains(strings.ToLower(r.Header.Get("Disposition-Notification-Options")), "pkcs7-signature") {
		if signed, _, err := signedMIME(report, s.Self); err == nil {
			body = signed
		}
	}
	e, _ := splitEntity(body)
	h := http.Header{}
	h.Set("AS2-Version", "1.2")
	h.Set("AS2-From", quote(s.Self.ID))
	h.Set("AS2-To", quote(partner.ID))
	h.Set("Message-ID", newMessageID(s.Self.ID))
	h.Set("Date", time.Now().UTC().Format(http.TimeFormat))
	h.Set("MIME-Version", "1.0")
	h.Set("Content-Type", e.header["content-type"])
	return e.body, h
}

// take records the message once and delivers it; a duplicate gets its MDN again.
func (s *Server) take(ctx context.Context, got Received) string {
	first, err := s.Seen.FirstTime(ctx, got.From, got.MessageID)
	if err != nil {
		return failed("unexpected-processing-error")
	}
	if !first {
		return duplicate
	}
	if err := s.Deliver(ctx, got); err != nil {
		return failed("unexpected-processing-error")
	}
	return processed
}

// open decrypts, checks the signature against the partner's pinned certificate, and
// returns the content with its MIC. Messages must be signed and encrypted.
func (s *Server) open(contentType string, body []byte, partner Partner) (Received, error) {
	if mediaType(contentType) != "application/pkcs7-mime" {
		return Received{}, fmt.Errorf("%w: %s", ErrInsecure, contentType)
	}
	inner, err := decrypt(body, s.Self)
	if err != nil {
		return Received{}, err
	}
	// Damaged ciphertext can decrypt to garbage: what does not read as MIME is a failed
	// decryption; MIME that is not signed is an insecure message.
	e, err := splitEntity(inner)
	if err != nil || e.header["content-type"] == "" {
		return Received{}, fmt.Errorf("%w: the content does not read as MIME", ErrDecryption)
	}
	if isCompressed(e) { // compressed after signing (RFC 5402)
		if inner, err = uncompress(e); err != nil {
			return Received{}, err
		}
		if e, err = splitEntity(inner); err != nil {
			return Received{}, err
		}
	}
	if mediaType(e.header["content-type"]) != "multipart/signed" {
		return Received{}, fmt.Errorf("%w: %s", ErrInsecure, e.header["content-type"])
	}
	signed, sig, err := signedParts(e)
	if err != nil {
		return Received{}, fmt.Errorf("%w: %w", ErrIntegrity, err) // the signed structure is damaged
	}
	if err := verifyDetached(signed, sig, partner.Cert); err != nil {
		return Received{}, err
	}
	content, err := splitEntity(signed)
	if err != nil {
		return Received{}, err
	}
	if isCompressed(content) { // compressed before signing: the MIC covers the compressed entity
		raw, err := uncompress(content)
		if err != nil {
			return Received{}, err
		}
		if content, err = splitEntity(raw); err != nil {
			return Received{}, err
		}
	}
	data, err := decodeBody(content)
	if err != nil {
		return Received{}, err
	}
	return Received{ContentType: content.header["content-type"], Filename: param(content.header["content-disposition"], "filename"),
		Body: data, MIC: mic(signed)}, nil
}

// messageIDPattern accepts the Message-IDs an MDN may quote back: angle brackets around
// printable ASCII without spaces (RFC 5322 msg-id, kept simple). Anything else is refused,
// so nothing a sender writes reaches the MDN unchecked.
var messageIDPattern = regexp.MustCompile(`^<[!-;=?-~]{1,248}>$`)

// answer writes the synchronous MDN, signed when the sender asked for a signed receipt.
func (s *Server) answer(w http.ResponseWriter, r *http.Request, partner Partner, m MDN) {
	body, header := s.mdnMessage(r, partner, m)
	for k, v := range header {
		w.Header()[k] = v
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// AS2 names with spaces are quoted in headers (RFC 4130, section 6.2).
func quote(name string) string {
	if strings.ContainsAny(name, " \t") {
		return `"` + name + `"`
	}
	return name
}

func unquote(v string) string { return strings.Trim(strings.TrimSpace(v), `"`) }
