package as2

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
)

// MDN is a message disposition notification (RFC 3798, as AS2 uses it).
type MDN struct {
	OriginalMessageID string
	FinalRecipient    string
	// Disposition is "automatic-action/MDN-sent-automatically; processed", optionally
	// followed by "/error: <reason>" or "/warning: <reason>".
	Disposition string
	MIC         string // Received-Content-MIC, empty when the message could not be read
}

// Processed reports whether the receiver took the message: processed, without error.
func (m MDN) Processed() bool {
	_, status, _ := strings.Cut(m.Disposition, ";")
	status = strings.TrimSpace(status)
	return status == "processed" || strings.HasPrefix(status, "processed/warning")
}

// Dispositions an MDN reports.
const (
	dispositionPrefix = "automatic-action/MDN-sent-automatically; "
	processed         = dispositionPrefix + "processed"
	duplicate         = dispositionPrefix + "processed/warning: duplicate-document"
)

func failed(reason string) string { return dispositionPrefix + "processed/error: " + reason }

// render builds the multipart/report entity of an MDN, Content-Type header included.
func (m MDN) render(reportingUA string) []byte {
	b := boundary()
	var buf bytes.Buffer
	buf.WriteString(`Content-Type: multipart/report; report-type=disposition-notification; boundary="` + b + `"` + "\r\n\r\n")
	buf.WriteString("--" + b + "\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\n")
	if m.Processed() {
		buf.WriteString("The AS2 message " + m.OriginalMessageID + " was received.\r\n")
	} else {
		buf.WriteString("The AS2 message " + m.OriginalMessageID + " could not be processed.\r\n")
	}
	buf.WriteString("--" + b + "\r\nContent-Type: message/disposition-notification\r\nContent-Transfer-Encoding: 7bit\r\n\r\n")
	buf.WriteString("Reporting-UA: " + reportingUA + "\r\n")
	buf.WriteString("Original-Recipient: rfc822; " + m.FinalRecipient + "\r\n")
	buf.WriteString("Final-Recipient: rfc822; " + m.FinalRecipient + "\r\n")
	buf.WriteString("Original-Message-ID: " + m.OriginalMessageID + "\r\n")
	if m.MIC != "" {
		buf.WriteString("Received-Content-MIC: " + m.MIC + "\r\n")
	}
	buf.WriteString("Disposition: " + m.Disposition + "\r\n")
	buf.WriteString("\r\n--" + b + "--\r\n")
	return buf.Bytes()
}

// parseMDN reads the disposition fields from a multipart/report entity.
func parseMDN(raw []byte) (MDN, error) {
	e, err := splitEntity(raw)
	if err != nil {
		return MDN{}, err
	}
	if mediaType(e.header["content-type"]) != "multipart/report" {
		return MDN{}, fmt.Errorf("%w: MDN is %s", ErrFormat, e.header["content-type"])
	}
	b := param(e.header["content-type"], "boundary")
	for _, part := range strings.Split(string(e.body), "--"+b) {
		pe, err := splitEntity([]byte(strings.TrimLeft(part, "\r\n")))
		if err != nil || mediaType(pe.header["content-type"]) != "message/disposition-notification" {
			continue
		}
		fields, err := splitEntity(append(append([]byte{}, pe.body...), "\r\n\r\n"...))
		if err != nil {
			return MDN{}, err
		}
		m := MDN{
			OriginalMessageID: fields.header["original-message-id"],
			Disposition:       fields.header["disposition"],
			MIC:               fields.header["received-content-mic"],
		}
		_, m.FinalRecipient, _ = strings.Cut(fields.header["final-recipient"], ";")
		m.FinalRecipient = strings.TrimSpace(m.FinalRecipient)
		if m.Disposition == "" {
			return MDN{}, errors.New("as2: MDN without a disposition")
		}
		return m, nil
	}
	return MDN{}, fmt.Errorf("%w: no disposition-notification part", ErrFormat)
}

// sameMIC compares two Received-Content-MIC values, ignoring spaces and the case of the
// algorithm name.
func sameMIC(a, b string) bool {
	norm := func(s string) string {
		v, alg, _ := strings.Cut(s, ",")
		return strings.TrimSpace(v) + "," + strings.ToLower(strings.TrimSpace(alg))
	}
	return norm(a) == norm(b)
}
