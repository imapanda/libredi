package email

import (
	"slices"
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

// Why the receiving server does not vouch for a sender, as Refusal.Reason says it: a bounded set,
// for the logs and a metric. A result other than a pass is its own reason (ReasonResult).
const (
	ReasonNoVerdict      = "no_verdict"      // no Authentication-Results header of our server at the top
	ReasonOtherServer    = "other_server"    // the topmost one is of another server
	ReasonUnreadable     = "unreadable"      // our server's header does not follow RFC 8601
	ReasonNotChecked     = "not_checked"     // our server does not report the check asked for
	ReasonAmbiguous      = "ambiguous"       // our server reports DMARC more than once in a header
	ReasonOtherDomain    = "other_domain"    // a pass, for a domain that is not the sender's
	ReasonNoSignature    = "no_signature"    // a DKIM pass, and no signature of the domain in the mail
	ReasonSeveralSenders = "several_senders" // not one From header with one address
)

// ReasonResult is the reason for a result of the check that is not a pass: "result_fail",
// "result_temperror" and so on, or "result_other" for one that RFC 8601, section 2.7, does not know.
func ReasonResult(result string) string {
	switch result {
	case "none", "fail", "policy", "neutral", "temperror", "permerror":
		return "result_" + result
	}
	return "result_other"
}

// maxResultsHeader is the longest Authentication-Results header read: servers write a few hundred
// bytes, and a mail may hold megabytes of header.
const maxResultsHeader = 64 << 10

// Authenticated reports whether the receiving server authServID vouches for fromDomain with the
// given method, in its Authentication-Results headers (RFC 8601), and why not. fields is the
// header of the mail, top first.
//
// Which headers are the receiving server's: servers add trace headers at the top, so its own are
// the Authentication-Results headers that carry authServID before the first one of another server
// and before the next Received field, which opens what this server was given. It writes one header
// for all its checks or one per check (RFC 8601, section 4), and in either case above anything
// that came with the mail: the topmost of them that reports the method decides, alone. What lies
// below, whatever id it carries, was there before and is not read. A mail whose topmost
// Authentication-Results header is another server's is refused.
//
// Two things are left to the receiving server, which RFC 8601 asks of it (sections 4.1 and 5): to
// remove the headers with its own id that come from outside, and to report the method for every
// mail. Either one is enough to keep the sender's headers out; without both, a header the sender
// wrote may be the topmost one to report the method, as a server that writes its headers below its
// own Received leaves nothing between them and the mail's.
//
// For DMARC, the one result must be a pass for the From domain. For DKIM, one signature that
// passes is enough, whatever the others give (RFC 6376, section 6.1: a bad signature is no
// signature), if its domain aligns with the From domain: the same or a parent of it
// ("partner.example" vouches for "mail.partner.example"), but not a top-level domain. That domain
// is header.d; or, from a server that reports only header.i, the domain of header.i, which is
// header.d or a subdomain of it (RFC 6376, section 3.5). The mail must also hold a DKIM-Signature
// of such a domain: a server may write no header at all for a mail without a signature.
func Authenticated(fields []Field, fromDomain, authServID, method string) (bool, string) {
	fromDomain = strings.ToLower(strings.TrimSuffix(fromDomain, "."))
	if fromDomain == "" || authServID == "" {
		return false, ReasonNoVerdict
	}
	ours := false
	for _, f := range fields {
		if ours && strings.EqualFold(f.Name, "Received") {
			break
		}
		if !strings.EqualFold(f.Name, "Authentication-Results") {
			continue
		}
		if len(f.Value) > maxResultsHeader {
			return false, ReasonUnreadable
		}
		id, infos, readable := parseResults(f.Value)
		if !strings.EqualFold(id, authServID) {
			if ours {
				return false, ReasonNotChecked
			}
			return false, ReasonOtherServer
		}
		ours = true
		if !readable {
			return false, ReasonUnreadable
		}
		of := ofMethod(infos, method)
		if len(of) == 0 {
			continue
		}
		if method == AuthDMARC {
			return dmarcVerdict(of, fromDomain)
		}
		if ok, why := dkimVerdict(of, fromDomain); !ok {
			return false, why
		}
		if !signedBy(fields, fromDomain) {
			return false, ReasonNoSignature
		}
		return true, ""
	}
	if ours {
		return false, ReasonNotChecked
	}
	return false, ReasonNoVerdict
}

// resinfo is one result of an Authentication-Results header: "dkim=pass header.d=partner.example".
type resinfo struct {
	method, result string
	props          []string // as written, in lower case: "header.d=partner.example"
}

// prop is the value of a property, unquoted; empty when it is not there, when it is there twice,
// or when it is not one plain value.
func (r resinfo) prop(key string) string {
	found, times := "", 0
	for _, p := range r.props {
		if k, v, _ := strings.Cut(p, "="); k == key {
			found, times = v, times+1
		}
	}
	if times != 1 {
		return ""
	}
	if len(found) > 1 && found[0] == '"' && found[len(found)-1] == '"' {
		found = found[1 : len(found)-1]
	}
	if strings.ContainsAny(found, "\"(") {
		return ""
	}
	return strings.TrimSuffix(found, ".")
}

// ofMethod are the results of a method, in the version of it that is known, 1.
func ofMethod(infos []resinfo, method string) []resinfo {
	var of []resinfo
	for _, r := range infos {
		name, version, versioned := strings.Cut(r.method, "/")
		if name == method && (!versioned || version == "1") {
			of = append(of, r)
		}
	}
	return of
}

func dmarcVerdict(of []resinfo, fromDomain string) (bool, string) {
	switch {
	case len(of) > 1:
		return false, ReasonAmbiguous
	case of[0].result != "pass":
		return false, ReasonResult(of[0].result)
	case of[0].prop("header.from") != fromDomain:
		return false, ReasonOtherDomain
	}
	return true, ""
}

func dkimVerdict(of []resinfo, fromDomain string) (bool, string) {
	why := ""
	for _, r := range of {
		switch domain := signer(r); {
		case r.result == "pass" && aligned(domain, fromDomain):
			return true, ""
		case r.result == "pass":
			why = ReasonOtherDomain
		case why == "" || aligned(domain, fromDomain):
			why = ReasonResult(r.result)
		}
	}
	return false, why
}

// signer is the domain a DKIM result is about: header.d, or the domain of header.i when the server
// reports no header.d.
func signer(r resinfo) string {
	for _, p := range r.props {
		if strings.HasPrefix(p, "header.d=") {
			return r.prop("header.d")
		}
	}
	return domainOf(r.prop("header.i"))
}

// aligned reports whether domain is fromDomain or a parent of it, and not a top-level domain.
func aligned(domain, fromDomain string) bool {
	return strings.Contains(domain, ".") && (domain == fromDomain || strings.HasSuffix(fromDomain, "."+domain))
}

// signedBy reports whether a DKIM-Signature field is of a domain aligned with fromDomain (its d=
// tag, RFC 6376, section 3.5). It says nothing of the signature's worth, which is the server's word.
func signedBy(fields []Field, fromDomain string) bool {
	for _, f := range fields {
		if !strings.EqualFold(f.Name, "DKIM-Signature") {
			continue
		}
		for tag := range strings.SplitSeq(f.Value, ";") {
			name, value, _ := strings.Cut(tag, "=")
			if strings.TrimSpace(name) == "d" && aligned(strings.ToLower(strings.TrimSpace(value)), fromDomain) {
				return true
			}
		}
	}
	return false
}

// parseResults reads the value of an Authentication-Results header: its authserv-id, and its
// results. It is not readable when a quoted string or a comment does not end, or when it is of
// another version than 1: what it says is then not known (RFC 8601, sections 2.6 and 7.8).
func parseResults(v string) (id string, infos []resinfo, readable bool) {
	parts, ended := words(v)
	if len(parts[0]) == 0 {
		return "", nil, false
	}
	id = strings.TrimSuffix(parts[0][0], "(")
	if len(id) > 1 && id[0] == '"' && id[len(id)-1] == '"' {
		id = id[1 : len(id)-1]
	}
	if !ended || len(parts[0]) > 2 || len(parts[0]) == 2 && strings.TrimSuffix(parts[0][1], "(") != "1" {
		return id, nil, false
	}
	for _, w := range parts[1:] {
		// The method goes up to the first "=": "dkim / 1 = pass" is the same as "dkim/1=pass". A part
		// without one is "none" (nothing was checked), or nothing this knows.
		n := slices.IndexFunc(w, func(word string) bool { return strings.Contains(word, "=") })
		if n < 0 {
			continue
		}
		method, result, _ := strings.Cut(strings.Join(w[:n+1], ""), "=")
		infos = append(infos, resinfo{method, strings.TrimSuffix(result, "("), w[n+1:]})
	}
	return id, infos, true
}

// words splits an Authentication-Results value into its parts, separated by ";", and each part into
// its words, in lower case; ended is false when a quoted string or a comment does not end. A quoted
// string stays inside one word, and comments, nested or not, are dropped (RFC 8601, RFC 5322): text
// that a sender chose, such as the quoted local part of its address that a server copies into
// smtp.mailfrom, never becomes a part or a word of its own. A word that a comment touches keeps its
// "(", so that a value a server copied with a parenthesis in it is not taken for what comes before.
// Words are separated by the white space of RFC 5322 (space, tab, CR, LF), and an "=" written with
// white space around it (dkim = pass, which RFC 8601 allows) is joined to its words again. There is
// always at least one part.
func words(v string) (parts [][]string, ended bool) {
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
			if word.Len() > 0 {
				word.WriteRune(r)
			}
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
	return append(parts, joinEquals(words)), !quoted && depth == 0
}

// joinEquals joins "dkim", "=", "pass" (or "dkim=", "pass", or "dkim", "=pass") into
// "dkim=pass". Only a side without an "=" of its own is joined, so that a value that is empty or
// ends with "=", such as the base64 of a header.b, never takes the next property in.
func joinEquals(words []string) []string {
	var out []string
	for _, w := range words {
		if n := len(out); n > 0 {
			prev := out[n-1]
			if (w == "=" || strings.HasPrefix(w, "=")) && !strings.Contains(prev, "=") ||
				strings.HasSuffix(prev, "=") && strings.Count(prev, "=") == 1 && !strings.Contains(w, "=") {
				out[n-1] = prev + w
				continue
			}
		}
		out = append(out, w)
	}
	return out
}

// domainOf is what follows the last @ of an address, or nothing without one.
func domainOf(address string) string {
	if i := strings.LastIndexByte(address, '@'); i >= 0 {
		return address[i+1:]
	}
	return ""
}
