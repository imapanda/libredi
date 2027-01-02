package email

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"

	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-message/textproto"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

// What a mail may hold around its files. Its files go to the archive as they are read; only its
// headers are held, and a field costs many times its bytes.
const (
	// maxMailHeader bounds the headers of a mail and of all its parts together, in bytes. Mail
	// servers refuse or cut headers long before.
	maxMailHeader = 256 << 10
	// maxMailHeaderLines bounds them in lines.
	maxMailHeaderLines = 5000
	// maxFilesPerMail bounds what one mail can create: an EDI mail carries a few files, and a mail of
	// many small parts would otherwise make as many messages.
	maxFilesPerMail = 100
	// maxNesting bounds the multiparts inside multiparts of a mail. Each one is read through all those
	// around it, so that the time to read a mail grows with the square of their number, and a mail that
	// people or programs write has a few: an answer with files, forwarded, signed.
	maxNesting = 20
	// maxParts bounds the parts of a mail, whatever they are: an empty one costs seven bytes.
	maxParts = 1000
)

// unreadable is what makes a mail one Libredi cannot take, whenever it is read again.
type unreadable struct{ code, text string }

func (u unreadable) Error() string { return u.text }

// Code is the errorCode of the logs (obs.Coder).
func (u unreadable) Code() string { return u.code }

var (
	errNesting error = unreadable{"MAIL_NESTED_TOO_DEEP", fmt.Sprintf("parts nested more than %d deep", maxNesting)}
	errHeaders error = unreadable{"MAIL_HEADERS_TOO_LONG",
		fmt.Sprintf("the headers of the mail and its parts are over %d KiB or %d lines", maxMailHeader>>10, maxMailHeaderLines)}
	errParts error = unreadable{"MAIL_TOO_MANY_PARTS", fmt.Sprintf("more than %d parts in the mail", maxParts)}
)

// malformed is the error of a parser, which may quote a line of the mail of any length.
func malformed(err error) error {
	return unreadable{"MAIL_MALFORMED", "the mail does not parse: " + brief(err.Error())}
}

// errStore marks a failure of the archive to keep a file: not the mail's.
var errStore = errors.New("the archive did not keep the file")

// file is a file of a mail, in the archive.
type file struct {
	name string // as the mail says it, or the one it is given (unnamed)
	ref  archive.Ref
	size int64
}

// nowhere is an archive that reads files and keeps none.
type nowhere struct{ archive.Archive }

// Put implements archive.Archive.
func (nowhere) Put(_ context.Context, r io.Reader) (archive.Ref, int64, error) {
	n, err := io.Copy(io.Discard, r)
	return "", n, err
}

// readHeader reads the header of a mail, within the limits on headers. With an error, it gives the
// fields before what does not parse.
func readHeader(raw []byte) (mail.Header, error) {
	m := newMeter(bytes.NewReader(raw))
	h, err := m.topHeader(bufio.NewReader(m))
	return mail.Header{Header: h}, err
}

// readMail reads a whole mail from r as it comes, and puts its files in the archive: the first
// maxFilesPerMail of them, while it counts them all. It holds nothing but one part's header and the
// buffers of the parsers. An error says the mail cannot be taken, except errStore, and the errors of
// r, which the caller knows better. check sees the header before anything else is read.
func readMail(ctx context.Context, r io.Reader, check func(mail.Header) error, a archive.Archive) (files []file, count int, err error) {
	m := newMeter(r)
	br := bufio.NewReader(m)
	h, err := m.topHeader(br)
	if err != nil {
		return nil, 0, err
	}
	if err := check(mail.Header{Header: h}); err != nil {
		return nil, 0, err
	}
	entity, err := gomessage.New(h, br)
	w := walk{ctx: ctx, m: m, archive: a}
	err = m.why(w.entity(entity, err, 0))
	return w.files, w.count, err
}

type walk struct {
	ctx     context.Context
	m       *meter
	archive archive.Archive
	files   []file
	count   int
	parts   int
}

// entity reads a mail or a part of one, made with the error err; depth multiparts are around it.
func (w *walk) entity(e *gomessage.Entity, err error, depth int) error {
	// An encoding that go-message cannot decode is an error even when that of the charset hides it:
	// the bytes would be taken undecoded. It ignores the one of a multipart, which has none.
	if enc := strings.ToLower(e.Header.Get("Content-Transfer-Encoding")); !encodings[enc] && e.MultipartReader() == nil {
		return unreadable{"MAIL_MALFORMED", fmt.Sprintf("unknown transfer encoding %q", brief(enc))}
	}
	// A text in a charset other than UTF-8 or US-ASCII comes with an "unknown charset" error and its
	// bytes as sent, which is what an interchange in ISO 8859-1 (UNOC) needs: Libredi registers no
	// charset converter, and that error is not one.
	if err != nil && !gomessage.IsUnknownCharset(err) {
		return malformed(err)
	}
	if e.MultipartReader() == nil {
		return w.leaf(e)
	}
	if depth == maxNesting {
		return errNesting
	}
	_, params, _ := e.Header.ContentType()
	parts := textproto.NewMultipartReader(e.Body, params["boundary"])
	for {
		w.m.enterHeader()
		p, err := parts.NextPart()
		w.m.leaveHeader()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return malformed(err)
		}
		if w.parts++; w.parts > maxParts {
			return errParts
		}
		h := gomessage.Header{Header: p.Header}
		if err := w.m.charge(h); err != nil {
			return err
		}
		part, err := gomessage.New(h, p)
		if err := w.entity(part, err, depth+1); err != nil {
			return err
		}
		// What is left of the part, as sent, so that only a header is read with the next one.
		if _, err := io.Copy(io.Discard, p); err != nil {
			return malformed(err)
		}
	}
}

// encodings are the transfer encodings go-message decodes.
var encodings = map[string]bool{"": true, "7bit": true, "8bit": true, "binary": true, "base64": true, "quoted-printable": true}

func (w *walk) leaf(e *gomessage.Entity) error {
	name, ok := filePart(e.Header)
	if !ok {
		return nil
	}
	if w.count++; w.count > maxFilesPerMail {
		return nil
	}
	if safeName(name) == "" {
		name = unnamed(e.Header, w.count)
	}
	body := &failing{r: e.Body}
	ref, size, err := w.archive.Put(w.ctx, body)
	switch {
	case err == nil:
		w.files = append(w.files, file{name, ref, size})
		return nil
	case errors.Is(err, archive.ErrTooLarge):
		return tooLargeFile{name, size, err}
	case body.err != nil:
		return unreadable{"MAIL_MALFORMED", fmt.Sprintf("the file %q cannot be read: %s", brief(name), brief(body.err.Error()))}
	default:
		return fmt.Errorf("%w %q: %w", errStore, brief(name), err)
	}
}

// unnamed is the name of a file that the mail gives none, or none that can be kept: its place among the
// files of the mail, the same each time the mail is read, and what its type says it is.
func unnamed(h gomessage.Header, place int) string {
	mediaType, _, err := h.ContentType()
	if err != nil {
		mediaType = h.Get("Content-Type")
	}
	ext := ""
	switch token(mediaType) {
	case "application/edifact", "application/edi-consent":
		ext = ".edi"
	case "application/edi-x12":
		ext = ".x12"
	case "application/xml", "text/xml":
		ext = ".xml"
	case "text/csv":
		ext = ".csv"
	case "text/plain":
		ext = ".txt"
	case "message/rfc822":
		ext = ".eml"
	}
	return fmt.Sprintf("part-%d%s", place, ext)
}

// tooLargeFile is a file over the maximum of its endpoint.
type tooLargeFile struct {
	name string
	size int64
	err  error
}

func (t tooLargeFile) Error() string { return fmt.Sprintf("the file %q: %v", brief(t.name), t.err) }
func (t tooLargeFile) Unwrap() error { return t.err }

// failing keeps the error of a reader, other than its end.
type failing struct {
	r   io.Reader
	err error
}

func (f *failing) Read(b []byte) (int, error) {
	n, err := f.r.Read(b)
	if err != nil && !errors.Is(err, io.EOF) {
		f.err = err
	}
	return n, err
}

// meter is what the parsers read a mail from. While they read a header it gives them no more than
// what is left for the headers, in small pieces, as they read ahead into the part that follows.
type meter struct {
	r            failing
	inHeader     bool
	bytes, lines int  // left for the headers
	room, rows   int  // left for the header being read
	over         bool // a header went over what was left
}

// ahead is the most a parser takes of what follows a header, and the room for a boundary line.
const ahead = 512

func newMeter(r io.Reader) *meter {
	return &meter{r: failing{r: r}, bytes: maxMailHeader, lines: maxMailHeaderLines}
}

func (m *meter) enterHeader() { m.inHeader, m.room, m.rows = true, m.bytes+2*ahead, m.lines+2*ahead }
func (m *meter) leaveHeader() { m.inHeader = false }

// Read implements io.Reader.
func (m *meter) Read(b []byte) (int, error) {
	if !m.inHeader {
		return m.r.Read(b)
	}
	n, err := m.r.Read(b[:min(len(b), ahead)])
	m.room -= n
	m.rows -= bytes.Count(b[:n], []byte("\n"))
	if m.room < 0 || m.rows < 0 {
		m.over = true
		return 0, errHeaders
	}
	return n, err
}

// why is the error to give for err, of a parser: some do not say what stopped their reading.
func (m *meter) why(err error) error {
	if m.over && err != nil {
		return errHeaders
	}
	return err
}

// charge takes a header that was read from what is left for them.
func (m *meter) charge(h gomessage.Header) error {
	for f := h.Fields(); f.Next(); {
		value := f.Value()
		m.bytes -= len(f.Key()) + len(value) + len(": \r\n")
		m.lines -= 1 + strings.Count(value, "\n")
	}
	if m.bytes < 0 || m.lines < 0 {
		return errHeaders
	}
	return nil
}

func (m *meter) topHeader(br *bufio.Reader) (gomessage.Header, error) {
	m.enterHeader()
	h, err := textproto.ReadHeader(br)
	m.leaveHeader()
	header := gomessage.Header{Header: h}
	if err != nil {
		return header, m.why(malformed(err))
	}
	return header, m.charge(header)
}

// ediTypes are the media types of EDI interchanges (RFC 1767).
var ediTypes = map[string]bool{
	"application/edifact":     true,
	"application/edi-x12":     true,
	"application/edi-consent": true,
}

// signatureTypes are the media types of the signature that mail programs add to a signed mail (S/MIME,
// PGP): a part of its own, often sent as an attachment. Only under the names they give it (smime.p7s): a
// file under another name is one, whatever its type says.
var signatureTypes = map[string]bool{
	"application/pkcs7-signature":   true,
	"application/x-pkcs7-signature": true,
	"application/pgp-signature":     true,
}

var signatureNames = map[string]bool{".p7s": true, ".asc": true, ".sig": true}

// filePart says whether a part of a mail is a file to take, from its header, and gives its name,
// which may be empty. A file is a part sent as an attachment; a part of an EDI type; a part that is
// neither text nor marked inline; or a part that has a file name, inline or text, as EDI translators
// often send them. A picture that the HTML body shows (a logo or a signature, with a Content-ID, and not
// sent as an attachment) is not a file, nor is the signature of the mail, nor its text without a file name.
func filePart(h gomessage.Header) (string, bool) {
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
	case signatureTypes[mediaType] && (name == "" || signatureNames[strings.ToLower(path.Ext(name))]):
		return "", false
	case disp == "attachment", ediTypes[mediaType]:
		return name, true
	case strings.HasPrefix(mediaType, "image/") && h.Get("Content-Id") != "":
		return "", false
	case disp != "inline" && !strings.HasPrefix(mediaType, "text/"):
		return name, true
	}
	return name, name != ""
}

// token keeps the value of a header without its parameters, in lower case: a header that does
// not parse is still read for what it says.
func token(v string) string {
	v, _, _ = strings.Cut(v, ";")
	return strings.ToLower(strings.TrimSpace(v))
}
