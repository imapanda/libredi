package service

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
)

// The rule on the file names of a delivery is the contract's (transport-deliver.schema.json), which
// the api and the worker read it from (#637). CheckDeliveryName says the same of every name, but for
// the length in bytes, which a schema cannot count: a name the flow was saved with is never refused
// here.
func FuzzDeliveryNamesFollowTheContract(f *testing.F) {
	for _, name := range []string{"orders-000123.edi", "con.d.txt", "COM10.txt", "lpt² .csv", "a:b", ".hidden", "a.", " a", "a\u202eb",
		"CONIN$", "a\u0085b", "\ufeffa", "ünï.csv", "", "..", "a/b", "a\\b", strings.Repeat("é", 100), strings.Repeat("é", 101)} {
		f.Add(name)
	}
	f.Fuzz(func(t *testing.T, name string) {
		if !utf8.ValidString(name) {
			return // JSON carries no such name
		}
		quoted, err := json.Marshal(name)
		if err != nil {
			t.Fatal(err)
		}
		job := `{"type":"transport.deliver","version":1,"messageId":"11111111-1111-4111-8111-111111111111","environment":"test",` +
			`"enqueuedAt":"2026-12-12T00:00:00Z","payload":{"endpoint":"erp","fileName":` + string(quoted) +
			`,"archiveSha256":"` + strings.Repeat("0", 64) + `"}}`
		contract := deliverSchemas.Check([]byte(job)) == nil && len(name) <= dropfolder.MaxDeliveryNameBytes
		if got := dropfolder.CheckDeliveryName(name) == nil; got != contract {
			t.Fatalf("%q: taken %v, by the contract %v", name, got, contract)
		}
	})
}
