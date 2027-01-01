package jobschema

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	genjobs "github.com/imapanda/libredi/services/connectors/internal/generated/jobs"
)

func contract(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contracts", "jobs", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The embedded copies are the contracts: scripts/generate-go.sh writes them, the drift check of
// the CI runs it, and this test fails first when one of them was changed by hand.
func TestTheEmbeddedSchemasAreTheContracts(t *testing.T) {
	for _, name := range []string{"job-envelope.schema.json", "transport-deliver.schema.json"} {
		embedded, err := genjobs.Schemas.ReadFile("schemas/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(embedded, contract(t, name)) {
			t.Errorf("internal/generated/jobs/schemas/%s differs from contracts/jobs: run scripts/generate-go.sh", name)
		}
	}
}

func TestTheExampleOfTheContractIsValid(t *testing.T) {
	v := MustNew()
	example := contract(t, filepath.Join("examples", "transport-deliver.json"))
	if err := v.Check(example); err != nil {
		t.Fatalf("Check(example) = %v", err)
	}
	if err := v.CheckEnvelope(example); err != nil {
		t.Fatalf("CheckEnvelope(example) = %v", err)
	}
}

// change returns the example job with one change made by edit.
func change(t *testing.T, edit func(job, payload map[string]any)) []byte {
	t.Helper()
	var job map[string]any
	if err := json.Unmarshal(contract(t, filepath.Join("examples", "transport-deliver.json")), &job); err != nil {
		t.Fatal(err)
	}
	payload, _ := job["payload"].(map[string]any)
	edit(job, payload)
	b, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestAJobThatBreaksItsSchemasIsRefusedWithWhereAndWhy(t *testing.T) {
	v := MustNew()
	for _, c := range []struct {
		name    string
		message []byte
		want    string
		// A value of the job that the error must not quote.
		secret string
	}{
		{"not JSON", []byte(`{"type": "transport.deliver",`), "the job is not JSON", ""},
		{"not an object", []byte(`["transport.deliver"]`), "the envelope is not valid: /: type", ""},
		{"an unknown environment", change(t, func(j, _ map[string]any) { j["environment"] = "staging" }),
			"the envelope is not valid: /environment: enum", "staging"},
		{"a message id that is no UUID", change(t, func(j, _ map[string]any) { j["messageId"] = "order-4711" }),
			"the envelope is not valid: /messageId: format", "order-4711"},
		{"a date that is no date", change(t, func(j, _ map[string]any) { j["enqueuedAt"] = "yesterday" }),
			"the envelope is not valid: /enqueuedAt: format", "yesterday"},
		{"a forged trace", change(t, func(j, _ map[string]any) { j["traceparent"] = "00-zz" }),
			"the envelope is not valid: /traceparent: pattern", "00-zz"},
		{"no payload", change(t, func(j, _ map[string]any) { delete(j, "payload") }),
			"the envelope is not valid: /: requires payload", ""},
		{"a payload that is no object", change(t, func(j, _ map[string]any) { j["payload"] = "orders.edi" }),
			"the envelope is not valid: /payload: type", "orders.edi"},
		{"version 0", change(t, func(j, _ map[string]any) { j["version"] = 0 }),
			"the envelope is not valid: /version: minimum", ""},
		{"a type it does not read", change(t, func(j, _ map[string]any) { j["type"] = "transport.cancel" }),
			"job type transport.cancel version 1 is not one the connectors read", ""},
		{"a version it does not read", change(t, func(j, _ map[string]any) { j["version"] = 2 }),
			"job type transport.deliver version 2 is not one the connectors read", ""},
		{"a version of a thousand digits", change(t, func(j, _ map[string]any) {
			j["version"] = json.Number(strings.Repeat("9", 1000))
		}), "the job is ambiguous: /version: a number with an exponent, or too long", strings.Repeat("9", 10)},
		{"a version with an exponent", change(t, func(j, _ map[string]any) { j["version"] = json.Number("1e1000000000") }),
			"the job is ambiguous: /version: a number with an exponent, or too long", ""},
		// encoding/json reads keys in any case: a twin key would be read and never checked.
		{"a twin of the message id", change(t, func(j, _ map[string]any) { j["messageid"] = "order-4711" }),
			"the job is ambiguous: /messageid: another key differs from it only in case", "order-4711"},
		{"a twin of the file name", change(t, func(_, p map[string]any) { p["FILENAME"] = "../../x" }),
			"the job is ambiguous: /payload/fileName: another key differs from it only in case", "../../x"},
		{"a job larger than a job can be", change(t, func(_, p map[string]any) {
			p["contentType"] = strings.Repeat("x", MaxJobBytes)
		}), "the job is larger than 65536 bytes", ""},
		{"a reference in upper case", change(t, func(_, p map[string]any) { p["archiveSha256"] = strings.Repeat("A", 64) }),
			"the payload is not valid: /payload/archiveSha256: pattern", strings.Repeat("A", 64)},
		{"a path for a name", change(t, func(_, p map[string]any) { p["fileName"] = "../../etc/passwd" }),
			"the payload is not valid: /payload/fileName: pattern", "passwd"},
		{"a control character in a name", change(t, func(_, p map[string]any) { p["fileName"] = "orders\u0007.edi" }),
			"the payload is not valid: /payload/fileName: pattern", ""},
		{"the parent folder for a name", change(t, func(_, p map[string]any) { p["fileName"] = ".." }),
			// A name may not start with a dot either (#472): both rules say so.
			"the payload is not valid: /payload/fileName: not; /payload/fileName: pattern", ""},
		{"an endpoint that is no name", change(t, func(_, p map[string]any) { p["endpoint"] = "Partner SFTP" }),
			"the payload is not valid: /payload/endpoint: pattern", "Partner SFTP"},
		{"no file name", change(t, func(_, p map[string]any) { delete(p, "fileName") }),
			"the payload is not valid: /payload: requires fileName", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			err := v.Check(c.message)
			var invalid *Error
			if !errors.As(err, &invalid) {
				t.Fatalf("Check() = %v, want an *Error", err)
			}
			if err.Error() != c.want {
				t.Fatalf("Check() = %q, want %q", err, c.want)
			}
			if c.secret != "" && strings.Contains(err.Error(), c.secret) {
				t.Fatalf("the error quotes a value of the job: %q", err)
			}
		})
	}
}

func TestAnEnvelopeIsCheckedWithoutItsPayload(t *testing.T) {
	v := MustNew()
	badPayload := change(t, func(_, p map[string]any) { p["archiveSha256"] = "x" })
	if err := v.CheckEnvelope(badPayload); err != nil {
		t.Fatalf("CheckEnvelope() = %v, want the envelope accepted", err)
	}
	if err := v.CheckEnvelope(change(t, func(j, _ map[string]any) { j["messageId"] = "x" })); err == nil {
		t.Fatal("CheckEnvelope() accepted a message id that is no UUID")
	}
}

func TestManyProblemsAreCounted(t *testing.T) {
	err := MustNew().Check(change(t, func(j, _ map[string]any) {
		for _, field := range []string{"messageId", "correlationId", "enqueuedAt", "traceparent", "environment", "type"} {
			j[field] = "x"
		}
	}))
	var invalid *Error
	if !errors.As(err, &invalid) || len(invalid.Problems) != maxProblems+1 ||
		!strings.HasPrefix(invalid.Problems[maxProblems], "and ") {
		t.Fatalf("Check() = %v, want %d problems and a count of the others", err, maxProblems)
	}
}

// The contracts write their patterns for ECMA-262, as JSON Schema says; Go's regexp reads them
// once their \uXXXX escapes are written as RE2 writes them.
func TestPatternsAreReadAsECMA262Writes(t *testing.T) {
	for _, c := range []struct {
		pattern, text string
		match         bool
	}{
		{`^[^/\\\u0000-\u001f\u007f]+$`, "orders.edi", true},
		{`^[^/\\\u0000-\u001f\u007f]+$`, "orders\n.edi", false},
		{`^[^/\\\u0000-\u001f\u007f]+$`, `in\orders.edi`, false},
		{`^\u0041$`, "A", true},
		// An escaped backslash, then the letters u0041: not an escape of a character.
		{`^a\\u0041$`, `a\u0041`, true},
	} {
		re, err := ecmaRegexp(c.pattern)
		if err != nil {
			t.Fatalf("ecmaRegexp(%q) = %v", c.pattern, err)
		}
		if got := re.MatchString(c.text); got != c.match {
			t.Errorf("%q matches %q: %v, want %v", c.pattern, c.text, got, c.match)
		}
	}
}
