// Package jobschema checks a job against the JSON Schemas of contracts/jobs when the connectors
// read it (#401): its envelope first, then the payload of its type and version. A job that does
// not follow them is never acted on: its consumer dead-letters it at once, with the problems
// found. The schemas are copies of the contracts embedded in the binary (internal/generated/jobs,
// written by scripts/generate-go.sh).
package jobschema

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	genjobs "github.com/imapanda/libredi/services/connectors/internal/generated/jobs"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
)

// maxProblems is how many problems an Error lists: enough to fix a job, short enough for a
// dead letter.
const maxProblems = 5

// MaxJobBytes is the largest job read: a job carries references to the archive, never a file,
// and is a few hundred bytes.
const MaxJobBytes = 64 * 1024

// Error says why a job does not follow its schemas. Its text names places in the job (JSON
// Pointers) and the rules they break, never a value of the job.
type Error struct {
	// What is wrong: the job is not JSON, its envelope or its payload is not valid, or its
	// type is not one this service reads.
	Reason   string
	Problems []string
}

func (e *Error) Error() string {
	if len(e.Problems) == 0 {
		return e.Reason
	}
	return e.Reason + ": " + strings.Join(e.Problems, "; ")
}

// Validator holds the compiled schemas: the envelope, and the payload of each job type the
// connectors read, by type and version.
type Validator struct {
	envelope *jsonschema.Schema
	payloads map[string]*jsonschema.Schema
}

// payloadFiles are the job types the connectors read: type@version, and the embedded file of the
// schema of their payload.
var payloadFiles = map[string]string{
	"transport.deliver@1": "transport-deliver.schema.json",
}

// New compiles the embedded schemas.
func New() (*Validator, error) {
	c := jsonschema.NewCompiler()
	c.AssertFormat() // uuid, date-time: a format is a rule of the contract, not a hint
	c.UseRegexpEngine(ecmaRegexp)
	compile := func(file string) (*jsonschema.Schema, error) {
		raw, err := genjobs.Schemas.ReadFile("schemas/" + file)
		if err != nil {
			return nil, err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", file, err)
		}
		object, _ := doc.(map[string]any)
		id, _ := object["$id"].(string)
		if id == "" {
			return nil, fmt.Errorf("%s has no $id", file)
		}
		if err := c.AddResource(id, doc); err != nil {
			return nil, fmt.Errorf("%s: %w", file, err)
		}
		return c.Compile(id)
	}
	envelope, err := compile("job-envelope.schema.json")
	if err != nil {
		return nil, err
	}
	v := &Validator{envelope: envelope, payloads: map[string]*jsonschema.Schema{}}
	for key, file := range payloadFiles {
		if v.payloads[key], err = compile(file); err != nil {
			return nil, err
		}
	}
	return v, nil
}

// MustNew is New for a package variable: the schemas are embedded, so an error is a bug of the
// build, which the tests catch.
func MustNew() *Validator {
	v, err := New()
	if err != nil {
		panic(fmt.Sprintf("jobschema: %v", err))
	}
	return v
}

// CheckEnvelope checks the envelope of a job only.
func (v *Validator) CheckEnvelope(message []byte) error {
	_, err := v.envelopeOf(message)
	return err
}

// Check checks a job: its envelope, then the payload of its type and version.
func (v *Validator) Check(message []byte) error {
	job, err := v.envelopeOf(message)
	if err != nil {
		return err
	}
	jobType, _ := job["type"].(string)
	version, _ := job["version"].(json.Number)
	payload, ok := v.payloads[jobType+"@"+version.String()]
	if !ok {
		// The envelope's pattern keeps the type to lower case and dots, and the version to an
		// integer, not their length: the reason says no more than a short one of each.
		shown := version.String()
		if len(jobType) > 64 {
			jobType = jobType[:64] + "..."
		}
		if len(shown) > 9 {
			shown = shown[:9] + "..."
		}
		return &Error{Reason: fmt.Sprintf("job type %s version %s is not one the connectors read", jobType, shown)}
	}
	if err := payload.Validate(job["payload"]); err != nil {
		return &Error{Reason: "the payload is not valid", Problems: problems(err, "/payload")}
	}
	return nil
}

func (v *Validator) envelopeOf(message []byte) (map[string]any, error) {
	if len(message) > MaxJobBytes {
		return nil, &Error{Reason: fmt.Sprintf("the job is larger than %d bytes", MaxJobBytes)}
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(message))
	if err != nil {
		return nil, &Error{Reason: "the job is not JSON"}
	}
	if problem := ambiguous(doc, ""); problem != "" {
		return nil, &Error{Reason: "the job is ambiguous", Problems: []string{problem}}
	}
	if err := v.envelope.Validate(doc); err != nil {
		return nil, &Error{Reason: "the envelope is not valid", Problems: problems(err, "")}
	}
	job, _ := doc.(map[string]any) // an object: the envelope schema says so
	return job, nil
}

// ambiguous finds what would let the schemas check one value and the service read another, or
// cost more to check than a job is worth:
//   - two keys of one object that differ only in case. The schemas match keys exactly, while
//     encoding/json, which reads the job into the service's structures, takes the last key that
//     matches in any case: "filename" after "fileName" would be read and never checked;
//   - a number written with an exponent, or longer than any count a job holds, which the integer
//     rules would have to work out at length.
//
// It returns the place of the first such thing, and an empty string when there is none.
func ambiguous(node any, at string) string {
	switch value := node.(type) {
	case map[string]any:
		seen := make(map[string]bool, len(value))
		keys := make([]string, 0, len(value))
		for key := range value {
			keys = append(keys, key)
		}
		slices.Sort(keys)
		for _, key := range keys {
			folded := strings.ToLower(key)
			if seen[folded] {
				// A key is text of the job: a short one at most is quoted.
				shown := key
				if len(shown) > 64 {
					shown = shown[:64] + "..."
				}
				return pointer(at, []string{shown}) + ": another key differs from it only in case"
			}
			seen[folded] = true
			if problem := ambiguous(value[key], pointer(at, []string{key})); problem != "" {
				return problem
			}
		}
	case []any:
		for i, item := range value {
			if problem := ambiguous(item, fmt.Sprintf("%s/%d", at, i)); problem != "" {
				return problem
			}
		}
	case json.Number:
		if len(value) > 20 || strings.ContainsAny(string(value), "eE") {
			return pointer(at, nil) + ": a number with an exponent, or too long"
		}
	}
	return ""
}

// problems lists the places of a validation error as "<JSON Pointer>: <rule>", sorted, at most
// maxProblems of them.
func problems(err error, prefix string) []string {
	var verr *jsonschema.ValidationError
	if !errors.As(err, &verr) {
		return []string{pointer(prefix, nil) + ": is not valid"}
	}
	var out []string
	var walk func(*jsonschema.ValidationError)
	walk = func(e *jsonschema.ValidationError) {
		if len(e.Causes) > 0 {
			for _, cause := range e.Causes {
				walk(cause)
			}
			return
		}
		out = append(out, pointer(prefix, e.InstanceLocation)+": "+rule(e))
	}
	walk(verr)
	slices.Sort(out)
	out = slices.Compact(out)
	if len(out) > maxProblems {
		out = append(out[:maxProblems], fmt.Sprintf("and %d more", len(out)-maxProblems))
	}
	return out
}

// rule names the rule of the schema that a place breaks; for missing properties, their names,
// which come from the schema.
func rule(e *jsonschema.ValidationError) string {
	switch k := e.ErrorKind.(type) {
	case *kind.Required:
		return "requires " + strings.Join(k.Missing, ", ")
	case *kind.Not: // names no keyword of its own
		return "not"
	}
	if path := e.ErrorKind.KeywordPath(); len(path) > 0 {
		return path[len(path)-1]
	}
	return "is not valid"
}

// ecmaRegexp compiles a pattern of the contracts with Go's regexp. JSON Schema writes patterns
// for ECMA-262, as ajv reads them in the TypeScript services; the one escape of ECMA-262 the
// contracts use that RE2 has not is \uXXXX (the control characters a file name may not hold),
// which becomes \x{XXXX}. Anything else RE2 cannot read fails the compilation, and the tests.
func ecmaRegexp(pattern string) (jsonschema.Regexp, error) {
	var b strings.Builder
	for i := 0; i < len(pattern); i++ {
		c := pattern[i]
		if c != '\\' || i+1 == len(pattern) {
			b.WriteByte(c)
			continue
		}
		if pattern[i+1] == 'u' && i+6 <= len(pattern) && isHex(pattern[i+2:i+6]) {
			b.WriteString(`\x{` + pattern[i+2:i+6] + `}`)
			i += 5
			continue
		}
		// Any other escape, \\ included, is kept as it is: its second character is not read again.
		b.WriteByte(c)
		b.WriteByte(pattern[i+1])
		i++
	}
	return regexp.Compile(b.String())
}

func isHex(s string) bool {
	for _, r := range s {
		if !strings.ContainsRune("0123456789abcdefABCDEF", r) {
			return false
		}
	}
	return true
}

var escape = strings.NewReplacer("~", "~0", "/", "~1")

func pointer(prefix string, location []string) string {
	var b strings.Builder
	b.WriteString(prefix)
	for _, token := range location {
		b.WriteByte('/')
		b.WriteString(escape.Replace(token))
	}
	if b.Len() == 0 {
		return "/"
	}
	return b.String()
}
