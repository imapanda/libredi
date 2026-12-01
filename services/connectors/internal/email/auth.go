package email

import (
	"regexp"
	"strings"
)

// Sender authentication modes for IMAPConfig.RequireAuthentication.
const (
	AuthDKIM  = "dkim"  // a dkim=pass whose signing domain (header.d) aligns with the From domain
	AuthDMARC = "dmarc" // a dmarc=pass for the From domain (header.from)
)

var comments = regexp.MustCompile(`\([^()]*\)`)

// Authenticated reports whether one of the Authentication-Results headers (RFC 8601)
// added by the receiving server authServID vouches for fromDomain with the given method.
// Headers stamped by any other authserv-id are ignored: a sender can write its own
// Authentication-Results, and only the receiving server's own verdict counts.
//
// DKIM alignment is relaxed, as in DMARC: header.d may be the From domain or a parent of
// it ("partner.example" vouches for "mail.partner.example").
func Authenticated(headers []string, fromDomain, authServID, method string) bool {
	fromDomain = strings.ToLower(strings.TrimSuffix(fromDomain, "."))
	if fromDomain == "" || authServID == "" {
		return false
	}
	for _, h := range headers {
		parts := strings.Split(comments.ReplaceAllString(h, " "), ";")
		id := strings.Fields(parts[0])
		if len(id) == 0 || !strings.EqualFold(id[0], authServID) {
			continue
		}
		for _, res := range parts[1:] {
			fields := strings.Fields(strings.ToLower(res))
			if len(fields) == 0 {
				continue
			}
			name, result, ok := strings.Cut(fields[0], "=")
			name, _, _ = strings.Cut(name, "/") // method version, if any
			if !ok || result != "pass" || name != method {
				continue
			}
			for _, prop := range fields[1:] {
				key, value, _ := strings.Cut(prop, "=")
				value = strings.Trim(strings.TrimPrefix(value, "@"), `"`)
				switch {
				case method == AuthDKIM && (key == "header.d" || key == "header.i"):
					if i := strings.LastIndexByte(value, '@'); i >= 0 {
						value = value[i+1:]
					}
					if value == fromDomain || strings.HasSuffix(fromDomain, "."+value) {
						return true
					}
				case method == AuthDMARC && key == "header.from" && value == fromDomain:
					return true
				}
			}
		}
	}
	return false
}

func domainOf(address string) string {
	if i := strings.LastIndexByte(address, '@'); i >= 0 {
		return address[i+1:]
	}
	return ""
}
