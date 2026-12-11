package service

import (
	"errors"
	"strings"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
)

// #472: the names Libredi gives the files it delivers, and their media types. decode checks a
// job against the schema of contracts/jobs (#401), then with the Go checks, which also bound the
// name to 255 bytes (the schema counts characters).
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
	{strings.Repeat("a", 255), true},
	{strings.Repeat("a", 256), false},
	{strings.Repeat("é", 128), false}, // 128 characters, 256 bytes of UTF-8
}

func TestDeliveryNamesTheContractAndTheConnectorsAgreeOn(t *testing.T) {
	for _, c := range deliveryNames {
		goErr := dropfolder.CheckDeliveryName(c.name)
		if (goErr == nil) != c.ok {
			t.Errorf("CheckDeliveryName(%q) = %v, want ok %v", c.name, goErr, c.ok)
		}
		_, _, err := decode(withField(t, "payload", map[string]any{"endpoint": "erp-in", "fileName": c.name,
			"archiveSha256": strings.Repeat("a", 64)}))
		if (err == nil) != c.ok || (err != nil && !errors.Is(err, errInvalidJob)) {
			t.Errorf("decode with the file name %q: %v, want ok %v", c.name, err, c.ok)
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
