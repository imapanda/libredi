package email

import (
	"strings"
)

// Sender authentication modes for IMAPConfig.RequireAuthentication.
const (
	AuthDKIM  = "dkim"  // a dkim=pass whose signing domain (header.d) aligns with the From domain
	AuthDMARC = "dmarc" // a dmarc=pass for the From domain (header.from); the default
	AuthNone  = "none"  // no check: the From header is taken as the sender wrote it
)

// Field is a header field of a mail: its name and its value.
type Field struct{ Name, Value string }

// Authenticated reports whether the receiving server authServID vouches for fromDomain
// with the given method, in its Authentication-Results headers (RFC 8601). fields is the header
// of the mail, top first.
//
// Only the block of Authentication-Results headers at the top counts, and only if it carries
// authServID: servers add trace headers at the top, so the first ones are the receiving
// server's own verdict. It writes one header for all its checks, or one per check (RFC 8601,
// section 2.2), as OpenDKIM and OpenDMARC behind Postfix do. A sender can write
// Authentication-Results headers too, even with
// the right authserv-id, and they sit below; and a header of another server above the
// receiving server's is suspect. So the block ends at the header of another server, or at the
// next Received, which a server adds above what it was given.
// The receiving server must add its verdict to every mail, and remove the
// Authentication-Results headers that come from outside with its authserv-id (RFC 8601,
// section 5). A mail with another header of that id below the block is refused: the server
// does not remove them, and nothing tells which one it wrote. So is one where two headers of the
// block have a result of the method: a server writes each check once.
//
// For DKIM, only the signing domain (header.d) counts, never header.i, which the signer
// chooses. Alignment is relaxed, as in DMARC: header.d may be the From domain or a parent of
// it ("partner.example" vouches for "mail.partner.example"), but not a top-level domain.
func Authenticated(fields []Field, fromDomain, authServID, method string) bool {
	fromDomain = strings.ToLower(strings.TrimSuffix(fromDomain, "."))
	if fromDomain == "" || authServID == "" {
		return false
	}
	// The results of the method in the one header of the block that has any.
	var results [][]string
	started, ended := false, false
	for _, f := range fields {
		if strings.EqualFold(f.Name, "Received") {
			ended = ended || started
			continue
		}
		if !strings.EqualFold(f.Name, "Authentication-Results") {
			continue
		}
		parts := resinfos(f.Value)
		switch ours := len(parts[0]) > 0 && strings.EqualFold(parts[0][0], authServID); {
		case ours && ended:
			return false // below the block
		case !ours && !started:
			return false // another server above ours
		case !ours:
			ended = true
			continue
		}
		started = true
		of := resultsOf(parts[1:], method)
		if len(of) > 0 && len(results) > 0 {
			return false // the check twice
		}
		results = append(results, of...)
	}
	// A pass for the domain, and no other result of the method for it: a server that copied a
	// sender's value unquoted could have let a second verdict in, and a fail next to a pass for
	// the same domain is no pass (another signature, for another domain, may fail).
	passed := false
	for _, words := range results {
		_, result, _ := strings.Cut(words[0], "=")
		for _, prop := range words[1:] {
			key, value, _ := strings.Cut(prop, "=")
			value = strings.Trim(value, `"`)
			var about bool
			switch {
			case method == AuthDKIM && key == "header.d" && strings.Contains(value, "."):
				about = value == fromDomain || strings.HasSuffix(fromDomain, "."+value)
			case method == AuthDMARC && key == "header.from":
				about = value == fromDomain
			}
			if !about {
				continue
			}
			if result != "pass" {
				return false
			}
			passed = true
		}
	}
	return passed
}

// resultsOf are the parts of an Authentication-Results header that hold a result of a method.
func resultsOf(parts [][]string, method string) [][]string {
	var of [][]string
	for _, words := range parts {
		if len(words) == 0 {
			continue
		}
		name, _, ok := strings.Cut(words[0], "=")
		name, _, _ = strings.Cut(name, "/") // method version, if any
		if ok && name == method {
			of = append(of, words)
		}
	}
	return of
}

// resinfos splits an Authentication-Results value into its parts, separated by ";", and each
// part into its words, in lower case. A quoted string stays inside one word, and comments,
// nested or not, are dropped (RFC 8601, RFC 5322): text that a sender chose, such as the
// quoted local part of its address that a server copies into smtp.mailfrom, never becomes a
// part or a word of its own. Words are separated by the white space of RFC 5322 (space, tab,
// CR, LF), and an "=" written with white space around it (dkim = pass, which RFC 8601 allows)
// is joined to its words again. There is always at least one part.
func resinfos(v string) [][]string {
	var parts [][]string
	var words []string
	var word strings.Builder
	depth, quoted, escaped := 0, false, false
	endWord := func() {
		if word.Len() > 0 {
			words = append(words, strings.ToLower(word.String()))
			word.Reset()
		}
	}
	for _, r := range v {
		switch {
		case escaped: // the character after a backslash, as it is
			escaped = false
			if depth == 0 {
				word.WriteRune(r)
			}
		case r == '\\' && (quoted || depth > 0):
			escaped = true
		case quoted:
			word.WriteRune(r)
			quoted = r != '"'
		case depth > 0:
			switch r {
			case '(':
				depth++
			case ')':
				depth--
			}
		case r == '"':
			quoted = true
			word.WriteRune(r)
		case r == '(':
			endWord()
			depth++
		case r == ';':
			endWord()
			parts = append(parts, joinEquals(words))
			words = nil
		case r == ' ' || r == '\t' || r == '\r' || r == '\n':
			endWord()
		default:
			word.WriteRune(r)
		}
	}
	endWord()
	return append(parts, joinEquals(words))
}

// joinEquals joins "dkim", "=", "pass" (or "dkim=", "pass", or "dkim", "=pass") into
// "dkim=pass". Only a side without an "=" of its own is joined, so that a value that ends with
// "=", such as the base64 of a header.b, never takes the next property in.
func joinEquals(words []string) []string {
	var out []string
	for _, w := range words {
		if n := len(out); n > 0 {
			prev := out[n-1]
			if (w == "=" || strings.HasPrefix(w, "=")) && !strings.Contains(prev, "=") ||
				strings.HasSuffix(prev, "=") && strings.Count(prev, "=") == 1 && !strings.HasPrefix(w, "=") {
				out[n-1] = prev + w
				continue
			}
		}
		out = append(out, w)
	}
	return out
}

func domainOf(address string) string {
	if i := strings.LastIndexByte(address, '@'); i >= 0 {
		return address[i+1:]
	}
	return ""
}
