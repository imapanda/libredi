package email

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"

	gomail "github.com/emersion/go-message/mail"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
)

func TestInlineTextTakesTextAndRefusesTheRest(t *testing.T) {
	for in, want := range map[string]string{
		"Certificate of Zoë expired\r\n\tseven days ago\f": "Certificate of Zoë expired\r\n\tseven days ago\f",
		"\xef\xbb\xbfavec BOM":                             "avec BOM",
		"":                                                 "",
	} {
		if got, err := InlineText(strings.NewReader(in)); err != nil || got != want {
			t.Errorf("InlineText(%q) = %q, %v", in, got, err)
		}
	}
	for name, in := range map[string]string{
		"not utf-8":   "Zo\xeb",
		"nul":         "a\x00b",
		"escape":      "\x1b[31mred",
		"delete":      "a\x7f",
		"c1 control":  "a\u0085b",
		"binary":      "PK\x03\x04\x14\x00",
		"too long":    strings.Repeat("a", MaxInlineText+1),
		"cut in rune": strings.Repeat("a", MaxInlineText-1) + "é",
	} {
		if _, err := InlineText(strings.NewReader(in)); !errors.Is(err, ErrNotText) {
			t.Errorf("%s: err = %v, want ErrNotText", name, err)
		}
	}
	if _, err := InlineText(strings.NewReader(strings.Repeat("a", MaxInlineText))); err != nil {
		t.Errorf("a text of exactly MaxInlineText bytes: %v", err)
	}
}

func TestSubjectFromFileName(t *testing.T) {
	for in, want := range map[string]string{
		"[Libredi] Certificate expires in 7 days.txt": "[Libredi] Certificate expires in 7 days",
		"report.TXT": "report",
		"invoic.edi": "invoic.edi",
		".txt":       ".txt",
	} {
		if got := SubjectFromFileName(in); got != want {
			t.Errorf("SubjectFromFileName(%q) = %q, want %q", in, got, want)
		}
	}
}

// A mail without attachments is a single text/plain part in UTF-8: the text is the body.
func TestSMTPSendsATextOnlyMailAsItsBody(t *testing.T) {
	cfg, be := startSMTP(t)
	s, err := NewSender(cfg, env, &archive.Memory{})
	if err != nil {
		t.Fatal(err)
	}
	text := "The certificate of partner « acme » expires in 7 days.\n"
	if _, err := s.Send(t.Context(), Mail{To: []string{"ops@libredi.test"}, Subject: "[Libredi] Certificate expiring", Text: text,
		MessageID: "alert-1@libredi.test"}); err != nil || len(be.messages) != 1 {
		t.Fatalf("%v, %d messages", err, len(be.messages))
	}
	r, err := gomail.CreateReader(bytes.NewReader(be.messages[0]))
	if err != nil {
		t.Fatal(err)
	}
	if mt, params, _ := r.Header.ContentType(); mt != "text/plain" || params["charset"] != "utf-8" {
		t.Fatalf("content type %s %v, want text/plain in utf-8", mt, params)
	}
	if subject, _ := r.Header.Subject(); subject != "[Libredi] Certificate expiring" {
		t.Fatalf("subject %q", subject)
	}
	part, err := r.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := part.Header.(*gomail.InlineHeader); !ok {
		t.Fatalf("part %T, want the inline body", part.Header)
	}
	body, _ := io.ReadAll(part.Body)
	if strings.ReplaceAll(string(body), "\r\n", "\n") != text { // SMTP carries CRLF line ends
		t.Fatalf("body %q, want %q", body, text)
	}
	if _, err := r.NextPart(); err != io.EOF {
		t.Fatalf("a second part: %v", err)
	}
}

// An attachment's media type keeps its parameters: given whole to the header, a type such as
// "text/csv; charset=utf-8" would be written empty (#472).
func TestSMTPKeepsTheParametersOfAnAttachmentsType(t *testing.T) {
	cfg, be := startSMTP(t)
	a := &archive.Memory{}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("H;PO-0100\n"))
	s, err := NewSender(cfg, env, a)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Send(t.Context(), Mail{To: []string{"orders@partner.test"}, Subject: "orders", Text: "attached",
		Attachments: []Attachment{{Filename: "orders.csv", ContentType: "text/csv; charset=utf-8", Ref: ref}},
		MessageID:   "csv-1@libredi.test"}); err != nil || len(be.messages) != 1 {
		t.Fatalf("%v, %d messages", err, len(be.messages))
	}
	r, err := gomail.CreateReader(bytes.NewReader(be.messages[0]))
	if err != nil {
		t.Fatal(err)
	}
	for {
		part, err := r.NextPart()
		if err != nil {
			t.Fatalf("no attachment: %v", err)
		}
		if h, ok := part.Header.(*gomail.AttachmentHeader); ok {
			if mt, params, err := h.ContentType(); err != nil || mt != "text/csv" || params["charset"] != "utf-8" {
				t.Fatalf("the attachment's type %q %v (%v), want text/csv in utf-8; header %q", mt, params, err, h.Get("Content-Type"))
			}
			return
		}
	}
}
