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

// Authenticated reports whether the receiving server authServID vouches for fromDomain
// with the given method, in its Authentication-Results header (RFC 8601).
//
// Only the topmost Authentication-Results header counts, and only if it carries
// authServID: servers add trace headers at the top, so the first one is the receiving
// server's own verdict. A sender can write Authentication-Results headers too, even with
// the right authserv-id, and they sit below; and a header of another server above the
// receiving server's is suspect. headers must be in the order of the message, top first.
// The receiving server must add its verdict to every mail, and remove the
// Authentication-Results headers that come from outside with its authserv-id (RFC 8601,
// section 5). A mail with another header of that id below the first is refused: the server
// does not remove them, and nothing tells which one it wrote.
//
// For DKIM, only the signing domain (header.d) counts, never header.i, which the signer
// chooses. Alignment is relaxed, as in DMARC: header.d may be the From domain or a parent of
// it ("partner.example" vouches for "mail.partner.example"), but not a top-level domain.
func Authenticated(headers []string, fromDomain, authServID, method string) bool {
	fromDomain = strings.ToLower(strings.TrimSuffix(fromDomain, "."))
	if fromDomain == "" || authServID == "" || len(headers) == 0 {
		return false
	}
	parts := resinfos(headers[0])
	if len(parts[0]) == 0 || !strings.EqualFold(parts[0][0], authServID) {
		return false
	}
	for _, h := range headers[1:] {
		if below := resinfos(h); len(below[0]) > 0 && strings.EqualFold(below[0][0], authServID) {
			return false
		}
	}
	// A pass for the domain, and no other result of the method for it: a server that copied a
	// sender's value unquoted could have let a second verdict in, and a fail next to a pass for
	// the same domain is no pass (another signature, for another domain, may fail).
	passed := false
	for _, words := range parts[1:] {
		if len(words) == 0 {
			continue
		}
		name, result, ok := strings.Cut(words[0], "=")
		name, _, _ = strings.Cut(name, "/") // method version, if any
		if !ok || name != method {
			continue
		}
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
