package email

import (
	"encoding/hex"
	"slices"
	"strings"
)

// Sender authentication modes for IMAPConfig.RequireAuthentication.
const (
	AuthDKIM  = "dkim"  // a dkim=pass whose signing domain (header.d) aligns with the From domain
	AuthDMARC = "dmarc" // a dmarc=pass for the From domain (header.from); the default
	AuthNone  = "none"  // no check: the From header is taken as the sender wrote it
)

// NoAuthServID, as the authserv-id of a mailbox, is for a receiving server that writes none in its
// Authentication-Results headers, against RFC 8601: Microsoft 365, whose headers begin with the first
// result ("spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=partner.example; dkim=pass ..."). Its headers
// are then the ones without an id at the top of the mail.
const NoAuthServID = "none"

// Field is a header field of a mail: its name and its value.
type Field struct{ Name, Value string }

// Why the receiving server does not vouch for a sender, as Refusal.Reason says it: a bounded set,
// for the logs and a metric. A result other than a pass is its own reason (ReasonResult).
const (
	ReasonNoVerdict      = "no_verdict"      // no Authentication-Results header of our server at the top
	ReasonOtherServer    = "other_server"    // the topmost one is of another server
	ReasonUnreadable     = "unreadable"      // our server's header does not follow RFC 8601
	ReasonNotChecked     = "not_checked"     // our server does not report the check asked for
	ReasonAmbiguous      = "ambiguous"       // our server reports a pass and something else for the same check
	ReasonOtherDomain    = "other_domain"    // a pass, for a domain that is not the sender's
	ReasonNoSignature    = "no_signature"    // a DKIM pass, and no signature of the domain in the mail
	ReasonOddSignature   = "odd_signature"   // a signature of the mail holds more than plain values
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
// that came with the mail: the topmost of them that reports the method decides, and any other that
// reports it must agree. What lies below, whatever id it carries, was there before and is not read.
// A mail whose topmost Authentication-Results header is another server's is refused.
//
// Two things are left to the receiving server, which RFC 8601 asks of it (sections 4.1 and 5): to
// remove the headers with its own id that come from outside, and to report the method for every
// mail. Either one is enough to keep the sender's headers out; without both, a header the sender
// wrote may be the topmost one to report the method, as a server that writes its headers below its
// own Received leaves nothing between them and the mail's.
//
// A server also copies parts of the mail into its header, and not every one quotes them as the RFC
// asks. So a mail whose signatures hold text that could pass for more than a value is refused
// (signatures), and so is a header whose comments and quotes do not close each in its place (words).
//
// For DMARC, the one result must be a pass for the From domain. For DKIM, a signature that passes
// must be of a domain that aligns with the From domain: the same or a parent of it
// ("partner.example" vouches for "mail.partner.example"), but not a top-level domain. That domain
// is header.d; or, from a server that reports only header.i, the domain of header.i, which is
// header.d or a subdomain of it (RFC 6376, section 3.5). No other signature of such a domain may
// have another result, the header may not hold more results than the mail has signatures, and the
// mail must hold a signature of such a domain: a server may write no header at all for a mail
// without one.
func Authenticated(fields []Field, fromDomain, authServID, method string) (bool, string) {
	fromDomain = strings.ToLower(strings.TrimSuffix(fromDomain, "."))
	if fromDomain == "" || authServID == "" {
		return false, ReasonNoVerdict
	}
	signers, plain := signatures(fields)
	ours, passed := false, false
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
			if !ours {
				return false, ReasonOtherServer
			}
			break
		}
		first := !ours
		ours = true
		if !readable {
			return false, ReasonUnreadable
		}
		of := ofMethod(infos, method)
		if len(of) == 0 {
			if first && method == AuthDMARC && severalMethods(infos) {
				break // one header for all its checks, and DMARC is not one of them
			}
			continue
		}
		if !plain {
			return false, ReasonOddSignature
		}
		ok, why := false, ""
		if method == AuthDMARC {
			ok, why = dmarcVerdict(of, fromDomain)
		} else {
			ok, why = dkimVerdict(of, fromDomain, signers)
		}
		switch {
		case !ok && passed:
			return false, ReasonAmbiguous
		case !ok:
			return false, why
		}
		passed = true
	}
	switch {
	case passed:
		return true, ""
	case ours:
		return false, ReasonNotChecked
	}
	return false, ReasonNoVerdict
}

// letIn reports whether the mail came with an Authentication-Results header that carries authServID: one
// below those that Authenticated takes for the receiving server's. It decides nothing about the mail, and
// says that the server does not remove these headers, as it should, or that the mail went through it
// twice. A server that writes no id gives nothing to tell them by.
func letIn(fields []Field, authServID string) bool {
	if authServID == "" || authServID == NoAuthServID {
		return false
	}
	ours, below := false, false
	for _, f := range fields {
		switch {
		case strings.EqualFold(f.Name, "Received"):
			below = ours
		case !strings.EqualFold(f.Name, "Authentication-Results"):
		case len(f.Value) > maxResultsHeader:
			below = ours
		default:
			id, _, _ := parseResults(f.Value)
			switch same := strings.EqualFold(id, authServID); {
			case same && below:
				return true
			case same:
				ours = true
			case !ours:
				return false // the topmost is another server's: authServId may not be the right one
			default:
				below = true
			}
		}
	}
	return false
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

// dkimVerdict takes the results of a header, and the domains of the signatures of the mail.
func dkimVerdict(of []resinfo, fromDomain string, signers []string) (bool, string) {
	passed, another, why := false, false, ""
	for _, r := range of {
		switch domain := signer(r); {
		case r.result == "pass" && aligned(domain, fromDomain):
			passed = true
		case r.result == "pass":
			if !another {
				why = ReasonOtherDomain
			}
		case aligned(domain, fromDomain):
			another, why = true, ReasonResult(r.result)
		case why == "":
			why = ReasonResult(r.result)
		}
	}
	switch {
	case !passed:
		return false, why
	case another, len(of) > len(signers) && len(signers) > 0:
		return false, ReasonAmbiguous
	case !slices.ContainsFunc(signers, func(d string) bool { return aligned(d, fromDomain) }):
		return false, ReasonNoSignature
	}
	return true, ""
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

// signatures gives the domain of each DKIM-Signature field (its d= tag, RFC 6376, section 3.5),
// empty when it has none, and whether all of them are plain: whether no tag, decoded as a server
// may copy it, holds a character that has a meaning in an Authentication-Results header. The
// signatures themselves are not looked at, which are base64, nor the lists of signed headers. It says
// nothing of a signature's worth, which is the server's word.
func signatures(fields []Field) (domains []string, plain bool) {
	plain = true
	for _, f := range fields {
		if !strings.EqualFold(f.Name, "DKIM-Signature") {
			continue
		}
		domain := ""
		for tag := range strings.SplitSeq(f.Value, ";") {
			name, value, _ := strings.Cut(tag, "=")
			name = strings.TrimSpace(name)
			switch name {
			case "b", "bh", "h", "z":
				continue
			case "d":
				domain = strings.ToLower(strings.TrimSpace(value))
			}
			plain = plain && plainTag(name) && plainTag(value)
		}
		domains = append(domains, domain)
	}
	return domains, plain
}

// plainTag reports whether the value of a tag, once its "=3B" are decoded (RFC 6376, section 2.11)
// and its folding removed, is made of the characters of addresses, domains and names.
func plainTag(v string) bool {
	v = strings.Map(func(r rune) rune {
		if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, v)
	for i := 0; i < len(v); i++ {
		c := v[i]
		if c == '=' {
			if i+2 >= len(v) {
				return false
			}
			decoded, err := hex.DecodeString(v[i+1 : i+3])
			if err != nil {
				return false
			}
			c, i = decoded[0], i+2
		}
		if c <= ' ' || c == 0x7f || strings.IndexByte(`"(),;<>\`, c) >= 0 {
			return false
		}
	}
	return true
}

// severalMethods reports whether a header holds the results of more than one method.
func severalMethods(infos []resinfo) bool {
	return slices.ContainsFunc(infos, func(r resinfo) bool { return r.method != infos[0].method })
}

// parseResults reads the value of an Authentication-Results header: its authserv-id, NoAuthServID when
// it begins with a result, and its results. It is not readable when a quoted string or a comment does not end, or when it is of
// another version than 1: what it says is then not known (RFC 8601, sections 2.6 and 7.8).
func parseResults(v string) (id string, infos []resinfo, readable bool) {
	parts, ended := words(v)
	if len(parts[0]) == 0 {
		return "", nil, false
	}
	if strings.Contains(parts[0][0], "=") {
		if !ended {
			return NoAuthServID, nil, false
		}
		return NoAuthServID, resinfos(parts), true
	}
	id = strings.TrimSuffix(parts[0][0], "(")
	if len(id) > 1 && id[0] == '"' && id[len(id)-1] == '"' {
		id = id[1 : len(id)-1]
	}
	if !ended || len(parts[0]) > 2 || len(parts[0]) == 2 && strings.TrimSuffix(parts[0][1], "(") != "1" {
		return id, nil, false
	}
	return id, resinfos(parts[1:]), true
}

// resinfos are the results that the parts of a header hold.
func resinfos(parts [][]string) []resinfo {
	var infos []resinfo
	for _, w := range parts {
		// The method goes up to the first "=": "dkim / 1 = pass" is the same as "dkim/1=pass". A part
		// without one is "none" (nothing was checked), or nothing this knows.
		n := slices.IndexFunc(w, func(word string) bool { return strings.Contains(word, "=") })
		if n < 0 {
			continue
		}
		method, result, _ := strings.Cut(strings.Join(w[:n+1], ""), "=")
		infos = append(infos, resinfo{method, strings.TrimSuffix(result, "("), w[n+1:]})
	}
	return infos
}

// words splits an Authentication-Results value into its parts, separated by ";", and each part into
// its words, in lower case; ended is false when a quoted string or a comment does not end, or when a
// comment ends inside a quotation: the text in it then closed it. A quoted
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
	quotation, torn := false, false // in a comment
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
			case '"':
				quotation = !quotation
			case ')':
				depth--
				torn = torn || quotation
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
			quotation = false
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
	return append(parts, joinEquals(words)), !quoted && depth == 0 && !torn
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
