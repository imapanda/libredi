package service

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
)

// #472: the names Libredi gives the files it delivers, and their media types. decode checks a
// job against the schema of contracts/jobs (#401), then with the Go checks, which also bound the
// name to 200 bytes (the schema counts characters): the temporary names a file is written
// under add up to 36 bytes to it, within the 255 of most file systems.
var deliveryNames = []struct {
	name string
	ok   bool
}{
	{"orders-000123.edi", true},
	{"ORDERS 2026-12-12.csv", true},
	{"[Libredi] Production - certificate expiring.txt", true},
	{"commande-été.csv", true},
	{"con.d.txt", false}, // the first part is a reserved name
	{"console.txt", true},
	{"COM10.txt", true},
	{"in/orders.edi", false},
	{"a\\b.edi", false},
	{"orders.edi:stream", false},
	{"what?.edi", false},
	{"a*b.edi", false},
	{"a\"b.edi", false},
	{"a<b>.edi", false},
	{"a|b.edi", false},
	{"a\nb.edi", false},
	{"a\u0085b.edi", false},   // C1 control (NEL)
	{"a\u202egnp.exe", false}, // right-to-left override: reads as another name
	{"a\u200bb.edi", false},   // zero-width space
	{"a\u2066b.edi", false},   // bidirectional isolate
	{"a\ufeffb.edi", false},   // byte order mark
	{" orders.edi", false},
	{"orders.edi ", false},
	{"orders.", false},
	{".hidden", false},
	{"..", false},
	{"CON", false},
	{"nul.txt", false},
	{"Lpt1.csv", false},
	{"com9", false},
	{"COM\u00b9.txt", false}, // superscript one: reserved too
	{"lpt\u00b3", false},
	{"CONIN$", false},
	{"conout$.log", false},
	{"CON .txt", false}, // Windows ignores the spaces before the extension
	{"COM\u00b9a.txt", true},
	{"CON\u0131N$.txt", true}, // a dotless i is not an I to Windows, nor to the contract
	{strings.Repeat("a", 200), true},
	{strings.Repeat("a", 201), false},
	{strings.Repeat("é", 100), true},  // 200 bytes of UTF-8
	{strings.Repeat("é", 101), false}, // 101 characters, 202 bytes of UTF-8
}

// overBytesOnly is a name whose only fault is its length in bytes, which the schema cannot count.
func overBytesOnly(name string) bool {
	return len(name) > dropfolder.MaxDeliveryNameBytes && utf8.RuneCountInString(name) <= dropfolder.MaxDeliveryNameBytes
}

func TestDeliveryNamesTheContractAndTheConnectorsAgreeOn(t *testing.T) {
	for _, c := range deliveryNames {
		goErr := dropfolder.CheckDeliveryName(c.name)
		if (goErr == nil) != c.ok {
			t.Errorf("CheckDeliveryName(%q) = %v, want ok %v", c.name, goErr, c.ok)
		}
		message := withField(t, "payload", map[string]any{"endpoint": "erp-in", "fileName": c.name,
			"archiveSha256": strings.Repeat("a", 64)})
		_, _, err := decode(message)
		if (err == nil) != c.ok || (err != nil && !errors.Is(err, errInvalidJob)) {
			t.Errorf("decode with the file name %q: %v, want ok %v", c.name, err, c.ok)
		}
		// The schema alone, as the worker checks it: the same answer, but for the bytes.
		if schemaOK := deliverSchemas.Check(message) == nil; schemaOK != (c.ok || overBytesOnly(c.name)) {
			t.Errorf("the schema alone on the file name %q: ok %v, want %v", c.name, schemaOK, c.ok || overBytesOnly(c.name))
		}
	}
}

func TestContentTypesOfADelivery(t *testing.T) {
	for _, c := range []struct {
		contentType string
		ok          bool
	}{
		{"application/edifact", true},
		{"text/csv; charset=utf-8", true},
		{`text/plain;charset="utf-8"`, true},
		{"application/vnd.libredi+json", true},
		{"csv", false},
		{"text/csv; charset", false},
		{"text/csv\r\nX-Injected: 1", false},
		{"text/" + strings.Repeat("a", 260), false},
		{"text /csv", false},
		{"text/csv; a=1; a=2", false},                    // one parameter twice
		{"text/plain; name=\"r\u00e9sum\u00e9\"", false}, // ASCII only: it goes into headers
		{"text/plain; name=\"a\u2028b\"", false},         // a line separator
	} {
		if validContentType(c.contentType) != c.ok {
			t.Errorf("validContentType(%q) = %v, want %v", c.contentType, !c.ok, c.ok)
		}
		_, _, err := decode(withField(t, "payload", map[string]any{"endpoint": "erp-in", "fileName": "orders.edi",
			"archiveSha256": strings.Repeat("a", 64), "contentType": c.contentType}))
		if (err == nil) != c.ok {
			t.Errorf("decode with the content type %q: %v, want ok %v", c.contentType, err, c.ok)
		}
	}
}

// The job's subject is the mail's when the endpoint has none (#472): an alert keeps its
// "Production: ..." subject, which its file name cannot.
func TestMailTakesTheSubjectOfTheJob(t *testing.T) {
	a := &archive.Memory{}
	ref, _, _ := a.Put(t.Context(), strings.NewReader("The certificate expires in 7 days.\n"))
	s := &Service{archive: a}
	d := Delivery{MessageID: "m1", FileName: "[Libredi] Production - certificate expiring.txt",
		Subject: "[Libredi] Production: certificate expiring", Ref: string(ref)}
	for _, body := range []string{BodyAttachment, BodyInlineText} {
		m, err := s.mail(t.Context(), SMTPEndpoint{To: []string{"ops@libredi.test"}, Body: body}, d)
		if err != nil || m.Subject != d.Subject {
			t.Errorf("body %s: subject %q, %v; want the job's", body, m.Subject, err)
		}
	}
	own := SMTPEndpoint{To: []string{"ops@libredi.test"}, Subject: "EDI files", Body: BodyInlineText}
	if m, _ := s.mail(t.Context(), own, d); m.Subject != "EDI files" {
		t.Errorf("subject %q, want the endpoint's own", m.Subject)
	}
	d.Subject = ""
	if m, _ := s.mail(t.Context(), SMTPEndpoint{To: []string{"ops@libredi.test"}, Body: BodyInlineText}, d); m.Subject != "[Libredi] Production - certificate expiring" {
		t.Errorf("subject %q, want the file name's without a subject in the job", m.Subject)
	}
}
