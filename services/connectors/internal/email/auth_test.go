package email

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	gomail "github.com/emersion/go-message/mail"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func resultsField(value string) Field { return Field{"Authentication-Results", value} }

// signature is the DKIM-Signature a mail signed by domain carries.
func signature(domain string) Field {
	return Field{"DKIM-Signature", "v=1; a=rsa-sha256; c=relaxed/relaxed;\r\n\td=" + domain + "; s=s1; h=From:To:Subject; bh=aGFzaA==; b=c2lnbmF0dXJl"}
}

func TestAuthenticated(t *testing.T) {
	const mx = testMX
	for _, c := range []struct {
		name   string
		header string
		domain string
		method string
		reason string // empty: authenticated
	}{
		{"dkim pass", mx + "; dkim=pass header.d=partner.test header.s=s1", "partner.test", AuthDKIM, ""},
		{"dkim parent domain", mx + "; dkim=pass header.d=partner.test", "mail.partner.test", AuthDKIM, ""},
		{"dkim of another signer, with our domain in header.i", mx + "; dkim=pass header.d=evil.test header.i=@partner.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		// RFC 6376, section 3.5: header.i is in header.d, or the signature does not verify.
		{"dkim header.i alone", mx + "; dkim=pass header.i=@partner.test header.s=s1 header.b=AbC=", "partner.test", AuthDKIM, ""},
		{"dkim header.i alone, of an address", mx + "; dkim=pass header.i=orders@partner.test", "mail.partner.test", AuthDKIM, ""},
		{"dkim header.i alone, of a subdomain", mx + "; dkim=pass header.i=@esp.partner.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"dkim header.i alone, of another domain", mx + "; dkim=pass header.i=@evil.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"dkim without a domain", mx + "; dkim=pass", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"dkim top-level domain", mx + "; dkim=pass header.d=test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"dkim other domain", mx + "; dkim=pass header.d=evil.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"dkim suffix trick", mx + "; dkim=pass header.d=rtner.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"dkim a domain twice", mx + "; dkim=pass header.d=partner.test header.d=evil.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"a final dot", mx + "; dkim=pass header.d=partner.test.", "partner.test.", AuthDKIM, ""},

		// Every result that is not a pass refuses, and says which.
		{"dkim none", mx + "; dkim=none", "partner.test", AuthDKIM, "result_none"},
		{"dkim fail", mx + "; dkim=fail (body hash did not verify) header.d=partner.test", "partner.test", AuthDKIM, "result_fail"},
		{"dkim policy", mx + "; dkim=policy policy.dkim-rules=unsigned-subject header.d=partner.test", "partner.test", AuthDKIM, "result_policy"},
		{"dkim neutral", mx + "; dkim=neutral header.d=partner.test", "partner.test", AuthDKIM, "result_neutral"},
		{"dkim temperror", mx + "; dkim=temperror header.d=partner.test", "partner.test", AuthDKIM, "result_temperror"},
		{"dkim permerror", mx + "; dkim=permerror header.d=partner.test", "partner.test", AuthDKIM, "result_permerror"},
		{"dkim a result nobody knows", mx + "; dkim=passed header.d=partner.test", "partner.test", AuthDKIM, "result_other"},
		{"dmarc none", mx + "; dmarc=none header.from=partner.test", "partner.test", AuthDMARC, "result_none"},
		{"dmarc temperror", mx + "; dmarc=temperror header.from=partner.test", "partner.test", AuthDMARC, "result_temperror"},
		{"dmarc permerror", mx + "; dmarc=permerror header.from=partner.test", "partner.test", AuthDMARC, "result_permerror"},
		{"nothing checked", mx + "; none", "partner.test", AuthDMARC, ReasonNotChecked},
		{"an id alone", mx, "partner.test", AuthDMARC, ReasonNotChecked},

		// Several results of the method.
		{"two signatures, the other signer's failed", mx + "; dkim=pass header.d=partner.test; dkim=fail header.d=esp.example", "partner.test", AuthDKIM, ""},
		{"two signatures, the other signer's first", mx + "; dkim=pass header.d=esp.example; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"two signatures of the sender", mx + "; dkim=pass header.d=partner.test header.s=s1; dkim=pass header.d=partner.test header.s=s2", "partner.test", AuthDKIM, ""},
		{"two signatures of the sender, one the server cannot check", mx + "; dkim=pass header.d=partner.test header.a=rsa-sha256; dkim=permerror (0-bit key) header.d=partner.test header.a=ed25519-sha256", "partner.test", AuthDKIM, ReasonAmbiguous},
		{"two signatures of the sender, the first broken", mx + "; dkim=fail header.d=partner.test header.s=s1; dkim=pass header.d=partner.test header.s=s2", "partner.test", AuthDKIM, ReasonAmbiguous},
		{"more results than the mail has signatures", mx + "; dkim=pass header.d=esp.example; dkim=pass header.d=partner.test; dkim=pass header.d=other.example", "partner.test", AuthDKIM, ReasonAmbiguous},
		{"two signatures, both broken", mx + "; dkim=fail header.d=partner.test; dkim=fail header.d=esp.example", "partner.test", AuthDKIM, "result_fail"},
		{"the sender's broken, another's passes", mx + "; dkim=pass header.d=esp.example; dkim=temperror header.d=partner.test", "partner.test", AuthDKIM, "result_temperror"},
		{"dmarc, a fail and a pass", mx + "; dmarc=fail header.from=partner.test; dmarc=pass header.from=partner.test", "partner.test", AuthDMARC, ReasonAmbiguous},
		{"dmarc, a pass and a fail", mx + "; dmarc=pass header.from=partner.test; dmarc=fail header.from=evil.test", "partner.test", AuthDMARC, ReasonAmbiguous},

		// Other servers.
		{"another server", "mx.evil.test; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonOtherServer},
		{"an id that ends like ours", "evil." + mx + "; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonOtherServer},
		{"an id that starts like ours", mx + ".evil.test; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonOtherServer},
		{"no authserv-id", "; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonOtherServer},
		{"an empty header", "", "partner.test", AuthDKIM, ReasonOtherServer},

		{"dmarc pass with comments", mx + " (a filter) 1; spf=pass smtp.mailfrom=partner.test; dmarc=pass (p=reject dis=none) header.from=Partner.Test", "partner.test", AuthDMARC, ""},
		{"dmarc other domain", mx + "; dmarc=pass header.from=evil.test", "partner.test", AuthDMARC, ReasonOtherDomain},
		{"dmarc of the parent domain", mx + "; dmarc=pass header.from=partner.test", "mail.partner.test", AuthDMARC, ReasonOtherDomain},
		{"dkim does not satisfy dmarc", mx + "; dkim=pass header.d=partner.test", "partner.test", AuthDMARC, ReasonNotChecked},

		// Forms RFC 8601 allows.
		{"white space around =", mx + "; dkim = pass header.d = partner.test", "partner.test", AuthDKIM, ""},
		{"dmarc with = apart", mx + "; dmarc= pass header.from =partner.test", "partner.test", AuthDMARC, ""},
		{"a folded header", mx + ";\r\n dkim=pass\r\n\theader.d=partner.test", "partner.test", AuthDKIM, ""},
		{"a comment wherever one may be", "(a) " + mx + " (b) 1 (c) ; (d) dkim (e) = (f) pass (g (h)) header.d=partner.test (i) ; (j)", "partner.test", AuthDKIM, ""},
		{"a comment that touches the id and the result", mx + "(a); dkim=pass(good signature) header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"a reason", mx + `; dkim=pass reason="good; signature" header.d=partner.test`, "partner.test", AuthDKIM, ""},
		{"a method version", mx + "; dkim/1=pass header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"a method version with white space", mx + "; dkim / 1 = pass header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"a method version we do not know", mx + "; dkim/2=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonNotChecked},
		{"a header version we do not know", mx + " 2; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonUnreadable},
		{"words after the id", mx + " 1 x; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonUnreadable},
		{"in upper case", strings.ToUpper(mx) + "; DKIM=PASS HEADER.D=PARTNER.TEST", "partner.test", AuthDKIM, ""},
		{"a quoted id", `"` + mx + `"; dkim=pass header.d=partner.test`, "partner.test", AuthDKIM, ""},
		{"a quoted header.from", mx + `; dmarc=pass header.from="partner.test"`, "partner.test", AuthDMARC, ""},
		{"a quoted string with a semicolon before", mx + `; spf=pass smtp.mailfrom="a;b"@partner.test; dmarc=pass header.from=partner.test`, "partner.test", AuthDMARC, ""},
		{"a signature ending with = before header.d", mx + "; dkim=pass header.b=abc= header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"an empty property before header.d", mx + "; dkim=pass header.b= header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"words without a result", mx + "; a b c; dkim pass; dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ""},
		{"empty parts", mx + ";; dkim=pass header.d=partner.test;", "partner.test", AuthDKIM, ""},

		// Text of the sender that a server copied into its header, and headers cut short.
		{"a verdict quoted in the sender's address", mx + `; spf=pass smtp.mailfrom="x;dmarc=pass header.from=partner.test x"@evil.test; dmarc=fail header.from=partner.test`, "partner.test", AuthDMARC, "result_fail"},
		{"a verdict in an escaped quote", mx + `; spf=pass smtp.mailfrom="x\";dmarc=pass header.from=partner.test"@evil.test`, "partner.test", AuthDMARC, ReasonNotChecked},
		{"a verdict in a nested comment", mx + "; dmarc=fail (a (b) ; dmarc=pass header.from=partner.test) header.from=partner.test", "partner.test", AuthDMARC, "result_fail"},
		{"a verdict copied without quotes", mx + "; spf=pass smtp.mailfrom=x;dmarc=pass header.from=partner.test x@evil.test; dmarc=fail header.from=partner.test", "partner.test", AuthDMARC, ReasonAmbiguous},
		{"a verdict in a reason", mx + `; dmarc=fail reason="dmarc=pass header.from=partner.test" header.from=evil.test`, "partner.test", AuthDMARC, "result_fail"},
		{"a parenthesis in a domain", mx + "; dkim=pass header.d=partner.test(x).evil.test", "partner.test", AuthDKIM, ReasonOtherDomain},
		{"a quote in a domain", mx + `; dkim=pass header.d=partner.test"x".evil.test`, "partner.test", AuthDKIM, ReasonOtherDomain},
		{"a quote that ends a domain", mx + `; dkim=pass header.d=partner.test""`, "partner.test", AuthDKIM, ReasonOtherDomain},
		{"a comment that an address with a quote closes", mx + `; spf=pass (mx: domain of "a) ; dkim=pass header.d=partner.test (x"@evil.test designates 192.0.2.1 as permitted sender) smtp.mailfrom=evil.test`, "partner.test", AuthDKIM, ReasonUnreadable},
		{"an address in a comment", mx + `; dkim=pass header.d=partner.test; spf=pass (mx: domain of "a b"@partner.test designates 192.0.2.1 as permitted sender)`, "partner.test", AuthDKIM, ""},
		{"an unterminated quote", mx + `; spf=pass smtp.mailfrom="x; dkim=pass header.d=partner.test`, "partner.test", AuthDKIM, ReasonUnreadable},
		{"an unterminated comment", mx + "; dkim=pass header.d=partner.test (x", "partner.test", AuthDKIM, ReasonUnreadable},
		{"an unterminated comment in a domain", mx + "; dkim=pass header.d=partner.test(.evil.test header.s=s1", "partner.test", AuthDKIM, ReasonUnreadable},
		{"a no-break space is no white space", mx + ";\u00a0dkim=pass header.d=partner.test", "partner.test", AuthDKIM, ReasonNotChecked},
	} {
		fields := []Field{resultsField(c.header), signature("partner.test"), signature("esp.example")}
		if ok, reason := Authenticated(fields, c.domain, mx, c.method); ok != (c.reason == "") || reason != c.reason {
			t.Errorf("%s: got %v, %q; want %q", c.name, ok, reason, c.reason)
		}
	}
	if ok, reason := Authenticated([]Field{signature("partner.test")}, "partner.test", mx, AuthDKIM); ok || reason != ReasonNoVerdict {
		t.Errorf("no header: got %v, %q", ok, reason)
	}
	for _, missing := range [][2]string{{"", mx}, {"partner.test", ""}} {
		if ok, _ := Authenticated([]Field{resultsField("; dmarc=pass header.from=")}, missing[0], missing[1], AuthDMARC); ok {
			t.Errorf("authenticated without a domain or an id: %q", missing)
		}
	}
}

// #662: a receiving server may write one header per check, one on top of the other (RFC 8601,
// section 4), as OpenDKIM and OpenDMARC behind Postfix do.
func TestAuthenticatedReadsOneHeaderPerCheck(t *testing.T) {
	dmarc := resultsField(testMX + "; dmarc=pass (p=none dis=none) header.from=partner.test")
	dkim := resultsField(testMX + "; dkim=pass (2048-bit key) header.d=partner.test header.i=@partner.test")
	spf := Field{"authentication-results", testMX + "; spf=pass smtp.mailfrom=partner.test"}
	relay := resultsField("relay.partner.test; dkim=pass header.d=partner.test")
	received := Field{"Received", "from smtp.partner.test by mx.libredi.test"}
	filter := Field{"DKIM-Filter", "OpenDKIM Filter v2.11.0 mx.libredi.test"}
	signed := signature("partner.test")
	for _, c := range []struct {
		name        string
		fields      []Field
		dmarc, dkim string
	}{
		{"dmarc above dkim", []Field{dmarc, dkim, received, signed}, "", ""},
		{"dkim above dmarc", []Field{dkim, dmarc, received, signed}, "", ""},
		{"below the server's own Received, as Postfix writes them", []Field{{"Return-Path", "<orders@partner.test>"}, received, dmarc, spf, filter, dkim, received, signed}, "", ""},
		{"another server's below ours", []Field{dmarc, dkim, relay, received, signed}, "", ""},
		{"another server's above ours", []Field{relay, dmarc, dkim, signed}, ReasonOtherServer, ReasonOtherServer},
		// RFC 8601, example B.5: two servers of ours, each with its checks.
		{"ours again below the next Received", []Field{dmarc, dkim, received, resultsField(testMX + "; spf=fail; dkim=fail header.d=partner.test"), received, signed}, "", ""},
		{"a check only below the next Received", []Field{dmarc, received, dkim, signed}, "", ReasonNotChecked},
		{"a check only below another server's", []Field{dmarc, relay, dkim, signed}, "", ReasonNotChecked},
		{"a check that failed, in its own header", []Field{resultsField(testMX + "; dmarc=fail header.from=partner.test"), dkim, signed}, "result_fail", ""},
		{"a check written twice", []Field{dmarc, dkim, dkim, signed}, "", ""},
		{"a check written twice, not the same", []Field{dmarc, dkim, resultsField(testMX + "; dkim=none; dmarc=none"), signed}, ReasonAmbiguous, ReasonAmbiguous},
		// One header for all the checks, and not one for DMARC: a second header is not the server's.
		{"a header of several checks, then another", []Field{resultsField(testMX + "; spf=pass; dkim=pass header.d=partner.test"), dmarc, signed}, ReasonNotChecked, ""},
		{"nothing to check, then a pass", []Field{dmarc, resultsField(testMX + "; dkim=none"), dkim, signed}, "", "result_none"},
		{"an unreadable header above", []Field{resultsField(testMX + "; spf=pass (x"), dmarc, dkim, signed}, ReasonUnreadable, ReasonUnreadable},
		{"a pass, and no signature in the mail", []Field{dmarc, dkim, received}, "", ReasonNoSignature},
		{"a pass, and a signature of another domain", []Field{dmarc, dkim, received, signature("evil.test"), {"DKIM-Signature", "d"}}, "", ReasonNoSignature},
		{"none of ours", []Field{received, filter, signed}, ReasonNoVerdict, ReasonNoVerdict},
	} {
		for method, want := range map[string]string{AuthDMARC: c.dmarc, AuthDKIM: c.dkim} {
			if ok, reason := Authenticated(c.fields, "partner.test", testMX, method); ok != (want == "") || reason != want {
				t.Errorf("%s: %s: got %v, %q; want %q", c.name, method, ok, reason, want)
			}
		}
	}
}

// A mail may hold megabytes of header, which are read before its sender is checked: a long header
// is refused unread, and the longest one read costs what its length does, not its square.
func TestAuthenticatedIsBoundedOnLongHeaders(t *testing.T) {
	for _, start := range []string{testMX + "; ", "x; ", testMX + "; dkim=pass ", testMX + "; " + strings.Repeat("(", 1000)} {
		for _, word := range []string{"a ", "a=", "= ", "a;", "( ", "\"\" ", "a = "} {
			header := start + strings.Repeat(word, (maxResultsHeader-len(start))/len(word))
			fields := []Field{resultsField(header), signature("partner.test")}
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			if ok, _ := Authenticated(fields, "partner.test", testMX, AuthDKIM); ok {
				t.Errorf("%.40q… is a pass", header)
			}
			runtime.ReadMemStats(&after)
			if took := after.TotalAlloc - before.TotalAlloc; took > 400*maxResultsHeader {
				t.Errorf("%.40q… of %d bytes took %d bytes of memory", header, len(header), took)
			}
		}
	}
	long := resultsField(testMX + "; dkim=pass header.d=partner.test (" + strings.Repeat("a", maxResultsHeader) + ")")
	if ok, reason := Authenticated([]Field{long, signature("partner.test")}, "partner.test", testMX, AuthDKIM); ok || reason != ReasonUnreadable {
		t.Errorf("a header over the limit: %v, %q; want %q", ok, reason, ReasonUnreadable)
	}
}

// Microsoft 365 writes no authserv-id, and repeats the name of the organisation between the results. The
// forms are those of its documentation (learn.microsoft.com, Email authentication in Microsoft 365), with
// other names.
func TestAuthenticatedOfAServerThatWritesNoID(t *testing.T) {
	received := Field{"Received", "from mail.partner.test by edge.mail.test"}
	const good = "spf=pass (sender IP is 192.0.2.1)\r\n smtp.mailfrom=partner.test; libredi.test; dkim=pass (signature was verified)\r\n" +
		" header.d=partner.test;libredi.test; dmarc=pass action=none\r\n header.from=partner.test;compauth=pass reason=100"
	for _, c := range []struct {
		name        string
		fields      []Field
		dmarc, dkim string
	}{
		{"all pass", []Field{{"Received", "x"}, resultsField(good), {"Received-SPF", "Pass"}, received}, "", ""},
		{"without the names between", []Field{resultsField("dkim=pass (signature was verified) header.d=partner.test;dmarc=pass action=none header.from=partner.test;"), received}, "", ""},
		{"no policy of the sender", []Field{resultsField("spf=none (sender IP is 192.0.2.1) smtp.mailfrom=partner.test; libredi.test; dkim=pass (signature was verified) header.d=partner.test; libredi.test; dmarc=bestguesspass action=none header.from=partner.test; compauth=pass reason=109"), received}, "result_other", ""},
		{"nothing signed", []Field{resultsField("dkim=none (message not signed)\r\n header.d=none;dmarc=none action=none header.from=partner.test;"), received}, "result_none", "result_none"},
		{"a pass of all together only", []Field{resultsField("spf=fail (sender IP is 192.0.2.1) smtp.mailfrom=partner.test; dkim=fail (body hash did not verify) header.d=partner.test;dmarc=fail action=none header.from=partner.test;compauth=pass reason=130"), received}, "result_fail", "result_fail"},
		{"another signer", []Field{resultsField("spf=none smtp.mailfrom=evil.test; dkim=pass (signature was verified) header.d=evil.test; dmarc=fail action=oreject header.from=partner.test; compauth=fail reason=001"), received}, "result_fail", ReasonOtherDomain},
		{"a sender's below", []Field{resultsField("dkim=none header.d=none;dmarc=fail header.from=partner.test"), received, resultsField(good)}, "result_fail", "result_none"},
		{"a sender's right below", []Field{resultsField("dkim=none header.d=none;dmarc=fail header.from=partner.test"), resultsField(good), received}, "result_fail", "result_none"},
		{"a header with an id on top", []Field{resultsField("mx.evil.test; dmarc=pass header.from=partner.test; dkim=pass header.d=partner.test"), resultsField(good), received}, ReasonOtherServer, ReasonOtherServer},
		{"a comment that does not end", []Field{resultsField("spf=pass (x; dmarc=pass header.from=partner.test"), received}, ReasonUnreadable, ReasonUnreadable},
	} {
		for method, want := range map[string]string{AuthDMARC: c.dmarc, AuthDKIM: c.dkim} {
			fields := append(slices.Clone(c.fields), signature("partner.test"))
			if ok, reason := Authenticated(fields, "partner.test", NoAuthServID, method); ok != (want == "") || reason != want {
				t.Errorf("%s: %s: %v, %q; want %q", c.name, method, ok, reason, want)
			}
		}
	}
	// A server with an id is not taken for one without, whatever a sender writes on top of nothing.
	if ok, reason := Authenticated([]Field{resultsField(good), signature("partner.test")}, "partner.test", testMX, AuthDMARC); ok || reason != ReasonOtherServer {
		t.Errorf("a header without an id for a server that has one: %v, %q", ok, reason)
	}
}

// Some servers copy the tags of a signature as they are, decoded: whatever they hold, in any mail, a
// signature of another domain does not pass for one of the From domain.
func TestAuthenticatedRefusesSignaturesThatAreNotPlain(t *testing.T) {
	const from = "partner.test"
	other := func(tags string) Field {
		return Field{"DKIM-Signature", "v=1; a=rsa-sha256; d=evil.test; " + tags + "; b=eA=="}
	}
	bogus := Field{"DKIM-Signature", "d=partner.test; b=eA=="} // which a server may not report
	for name, fields := range map[string][]Field{
		"a result in header.i": {resultsField(testMX + "; dkim=pass (2048-bit key) header.d=evil.test header.i=x; dkim=pass header.d=partner.test y@evil.test header.b=eA"),
			other("i=x=3B=20dkim=3Dpass=20header.d=3Dpartner.test=20y@evil.test"), bogus},
		"a property in header.i": {resultsField(testMX + "; dkim=pass (2048-bit key) header.i=@partner.test x@evil.test"),
			other("i=@partner.test=20x@evil.test"), bogus},
		"a comment in header.d": {resultsField(testMX + "; dkim=pass header.d=partner.test (.evil.test header.i=@x) header.b=eA"),
			{"DKIM-Signature", "d=partner.test (.evil.test; i=@x); b=eA=="}, bogus},
		"dmarc in header.i": {resultsField(testMX + "; dkim=pass header.d=evil.test header.i=x; dmarc=pass header.from=partner.test y@evil.test"),
			other("i=x=3B=20dmarc=3Dpass=20header.from=3Dpartner.test=20y@evil.test"), bogus},
	} {
		for _, method := range []string{AuthDKIM, AuthDMARC} {
			if ok, reason := Authenticated(fields, from, testMX, method); ok {
				t.Errorf("%s: %s: a pass", name, method)
			} else if strings.HasPrefix(name, "dmarc") == (method == AuthDMARC) && reason != ReasonOddSignature {
				t.Errorf("%s: %s: %q, want %q", name, method, reason, ReasonOddSignature)
			}
		}
	}
	// What signatures hold in real mails is plain.
	for _, tags := range []string{"i=@partner.test", "i=orders+1@mail.partner.test", "i=bounce=2B12-a=3Dpartner.test@partner.test", "i=o.r_d-e'r@partner.test; s=2027-01._x",
		"c=relaxed/simple; q=dns/txt; t=1798750000; x=1799354800; l=120", "h=From : To : Subject; z=From:=20\"x\"=20<a@b.test>|To:x", "s=s1;\r\n\tr=y; "} {
		fields := []Field{resultsField(testMX + "; dkim=pass header.d=partner.test"), {"DKIM-Signature", "v=1; a=rsa-sha256; d=partner.test; " + tags + "; bh=eA==; b=e A = ="}}
		if ok, reason := Authenticated(fields, from, testMX, AuthDKIM); !ok {
			t.Errorf("%q: %s", tags, reason)
		}
	}
	for _, v := range []string{"a=", "a=3", "a=zz", "a=0Ab", "a=09b", "a=20b", "a=3Bb", "a;", "\"a\"", "a(b", `a\b`, "a=00b", "a\x00", "a=5Cb"} {
		if plainTag(v) {
			t.Errorf("%q is plain", v)
		}
	}
}

// Whatever Authentication-Results headers come with a mail, and wherever they are in it, a forged
// pass does not let it in; and a forged fail keeps it out only right below the headers of a server
// that writes them below its own Received, where nothing tells them apart. Each way servers lay out
// their headers is tried with each verdict, and each header a sender may write at each place below
// the server's own.
func TestAuthenticatedIgnoresWhatComesWithTheMail(t *testing.T) {
	received := Field{"Received", "from smtp.partner.test by mx.libredi.test"}
	type verdict struct {
		dmarc, dkim string
		pass        bool
	}
	verdicts := []verdict{
		{"dmarc=pass header.from=partner.test", "dkim=pass header.d=partner.test", true},
		{"dmarc=fail header.from=partner.test", "dkim=fail header.d=partner.test", false},
		{"dmarc=none header.from=partner.test", "dkim=none", false},
		{"dmarc=temperror header.from=partner.test", "dkim=temperror header.d=partner.test", false},
		{"dmarc=permerror header.from=partner.test", "dkim=pass header.d=evil.test", false},
	}
	layouts := map[string]func(verdict) []Field{
		"one header above Received": func(v verdict) []Field {
			return []Field{resultsField(testMX + "; spf=pass; " + v.dkim + "; " + v.dmarc), received}
		},
		"one header below Received": func(v verdict) []Field {
			return []Field{received, resultsField(testMX + "; " + v.dmarc + "; " + v.dkim)}
		},
		"a header per check above Received": func(v verdict) []Field {
			return []Field{resultsField(testMX + "; " + v.dmarc), resultsField(testMX + "; " + v.dkim), received}
		},
		"a header per check below Received": func(v verdict) []Field {
			return []Field{received, resultsField(testMX + "; " + v.dmarc), {"X-Filter", "yes"}, resultsField(testMX + "; " + v.dkim)}
		},
	}
	// What a sender may write: names as servers compare them, or not; ids as ours; any verdict.
	var written []Field
	for _, name := range []string{"Authentication-Results", "AUTHENTICATION-RESULTS"} {
		for _, id := range []string{testMX, strings.ToUpper(testMX), `"` + testMX + `"`, "(x) " + testMX + " 1", "mx.evil.test", ""} {
			for _, v := range []string{"dmarc=pass header.from=partner.test; dkim=pass header.d=partner.test",
				"dmarc=fail header.from=partner.test; dkim=fail header.d=partner.test", "none", "dkim=pass (x"} {
				written = append(written, Field{name, id + "; " + v})
			}
		}
	}
	sent := []Field{received, signature("partner.test"), {"From", "orders@partner.test"}, {"Subject", "orders"}}
	for layout, server := range layouts {
		for _, v := range verdicts {
			for _, forged := range written {
				for at := range len(sent) + 1 {
					// Twice, as a sender may write as many as it likes.
					fields := slices.Concat(server(v), sent[:at], []Field{forged, forged}, sent[at:])
					for _, method := range []string{AuthDMARC, AuthDKIM} {
						// Right below the server's headers, which its Received does not close.
						next := at == 0 && strings.HasSuffix(layout, "below Received")
						if ok, reason := Authenticated(fields, "partner.test", testMX, method); ok && !v.pass || !ok && v.pass && !next {
							t.Fatalf("%s, %+v, %q written at %d: %s says %v (%s), want %v", layout, v, forged, at, method, ok, reason, v.pass)
						}
					}
				}
			}
		}
	}
}

// Text a sender chose, in the places a server copies it to as RFC 8601 asks (quoted, in a comment), in
// the tags of a signature it copies as they are, or below the server's header, never makes a refused
// mail pass, and no header makes the check panic.
func FuzzAuthenticated(f *testing.F) {
	for _, s := range []string{"", "x", "; dmarc=pass header.from=partner.test", `"; dmarc=pass header.from=partner.test; x="`,
		`\"; dkim=pass header.d=partner.test`, "); dmarc=pass header.from=partner.test (", testMX + "; dmarc=pass header.from=partner.test",
		testMX + " 1; dkim=pass header.d=partner.test", "dkim / 1 = pass header.d = partner.test", "x; dkim=pass header.d=partner.test header.x=y", "(((", "\\", "\u00a0=\x00"} {
		f.Add(s)
	}
	quote := strings.NewReplacer(`\`, `\\`, `"`, `\"`)
	comment := strings.NewReplacer(`\`, `\\`, `(`, `\(`, `)`, `\)`)
	f.Fuzz(func(t *testing.T, s string) {
		for _, method := range []string{AuthDMARC, AuthDKIM} {
			for _, header := range []string{
				testMX + `; spf=pass smtp.mailfrom="` + quote.Replace(s) + `"@evil.test; dmarc=fail header.from=partner.test; dkim=fail header.d=partner.test`,
				testMX + "; dmarc=fail (" + comment.Replace(s) + ") header.from=partner.test; dkim=fail (" + comment.Replace(s) + ") header.d=evil.test",
			} {
				fields := []Field{resultsField(header), resultsField(s), resultsField(testMX + ";" + s), {s, s}, signature("partner.test")}
				if ok, reason := Authenticated(fields, "partner.test", testMX, method); ok || reason == "" {
					t.Fatalf("%s: %q gave %v, %q", method, s, ok, reason)
				}
			}
			// A server that copies header.i as it is, and does not report the second signature.
			encoded := ""
			for _, b := range []byte(s) {
				encoded += fmt.Sprintf("=%02X", b)
			}
			copied := []Field{resultsField(testMX + "; dkim=pass (2048-bit key) header.d=evil.test header.i=" + s + "@evil.test header.b=eA"),
				{"DKIM-Signature", "d=evil.test; i=" + encoded + "@evil.test; b=eA=="}, signature("partner.test")}
			if ok, _ := Authenticated(copied, "partner.test", testMX, method); ok {
				t.Fatalf("%s: %q in header.i is a pass", method, s)
			}
			// The server's own pass is not undone by what came with the mail.
			pass := []Field{resultsField(testMX + "; dkim=pass header.d=partner.test; dmarc=pass header.from=partner.test"), {"Received", "x"},
				resultsField(s), {"X-" + s, s}, signature("partner.test")}
			if ok, reason := Authenticated(pass, "partner.test", testMX, method); !ok {
				t.Fatalf("%s: %q below a pass gave %q", method, s, reason)
			}
			// A header of ours with any text: no panic, and a reason exactly when it is refused.
			if ok, reason := Authenticated([]Field{resultsField(s), resultsField(testMX + s)}, "partner.test", testMX, method); ok != (reason == "") {
				t.Fatalf("%s: %q gave %v, %q", method, s, ok, reason)
			}
		}
	})
}

// The same over IMAP: a genuine mail with a header per check is taken, and a mail whose sender
// wrote the same headers below the server's fail is not.
func TestIMAPTakesAMailWithOneHeaderPerCheck(t *testing.T) {
	ours := []string{
		"Received: from smtp.partner.test by " + testMX + " (Postfix) with ESMTPS id 1",
		"Authentication-Results: " + testMX + ";\r\n\tdmarc=pass (p=none dis=none) header.from=partner.test",
		"Authentication-Results: " + testMX + ";\r\n\tdkim=pass (2048-bit key) header.d=partner.test\r\n\theader.i=@partner.test",
		"Received: from erp.partner.test by smtp.partner.test",
		"DKIM-Signature: v=1; a=rsa-sha256; d=partner.test; s=s1; h=From; bh=eA==; b=eA==",
	}
	forged := slices.Concat([]string{ours[0], "Authentication-Results: " + testMX + "; dmarc=fail header.from=partner.test; dkim=none"}, ours)
	// The name as a filter that compares it strictly does not see it.
	spaced := []string{"Authentication-Results: " + testMX + "; none", "Authentication-Results : " + testMX + "; dmarc=fail header.from=partner.test; dkim=none"}
	for _, mode := range []string{"", AuthDKIM} {
		cfg, user := startIMAP(t, raw("orders@partner.test", "1@partner.test", ours...), raw("orders@partner.test", "2@partner.test", forged...),
			raw("orders@partner.test", "3@partner.test", slices.Concat(spaced, ours[3:])...))
		if err := user.Create("Errors", nil); err != nil {
			t.Fatal(err)
		}
		cfg.RequireAuthentication, cfg.AuthServID, cfg.ErrorMailbox = mode, testMX, "Errors"
		p, err := NewPoller("mailbox-1", cfg, env)
		if err != nil {
			t.Fatal(err)
		}
		var refused []Refusal
		p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
		p.Deliver = func(context.Context, Received) error { return nil }
		p.Rejected = func(r Refusal) { refused = append(refused, r) }
		got, err := p.PollOnce(t.Context())
		if err != nil || len(got) != 1 || got[0].MessageID != "1@partner.test" {
			t.Fatalf("%q: got %+v, %v; want the genuine mail", mode, got, err)
		}
		why := "result_fail"
		if mode == AuthDKIM {
			why = "result_none"
		}
		if len(refused) != 2 || refused[0].Code != RefusedAuthentication || refused[0].Reason != why || refused[1].Reason != why {
			t.Fatalf("%q: refused %+v, want the two others: %s", mode, refused, why)
		}
		if n := mailboxCount(t, user, "Errors"); n != 2 {
			t.Fatalf("%q: %d mails in Errors, want 2", mode, n)
		}
	}
}

// Two mails that hold the same file, neither with a Message-ID: the place of each in the mailbox
// tells them apart, as their Message-ID would (#579).
func TestIMAPNamesEachMailItTakesAFileFrom(t *testing.T) {
	verdict := []string{"mx.libredi.test; dmarc=pass header.from=partner.test"}
	strip := func(raw []byte) []byte {
		return regexp.MustCompile(`(?m)^Message-Id:.*\r\n`).ReplaceAll(raw, nil)
	}
	cfg, _ := startIMAP(t,
		strip(signedMessage(t, "orders@partner.test", "gone@partner.test", verdict, "same")),
		strip(signedMessage(t, "orders@partner.test", "gone@partner.test", verdict, "same")),
		signedMessage(t, "orders@partner.test", "3@partner.test", verdict, "same"))
	cfg.RequireAuthentication, cfg.AuthServID = "", "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 3 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if got[0].MessageID != "" || got[1].MessageID != "" || got[2].MailID != "3@partner.test" {
		t.Fatalf("got %+v", got)
	}
	if got[0].MailID == "" || got[0].MailID == got[1].MailID {
		t.Fatalf("the two mails are named %q and %q", got[0].MailID, got[1].MailID)
	}
}

// signedMessage is a mail with Authentication-Results headers and one attachment.
func signedMessage(t *testing.T, from, id string, results []string, content string) []byte {
	t.Helper()
	var h gomail.Header
	for _, r := range results {
		h.Add("Authentication-Results", r)
	}
	h.Add("DKIM-Signature", strings.ReplaceAll(signature(domainOf(from)).Value, "\r\n", ""))
	h.SetAddressList("From", []*gomail.Address{{Address: from}})
	h.SetMessageID(id)
	h.SetSubject("orders")
	var buf bytes.Buffer
	w, err := gomail.CreateWriter(&buf, h)
	if err != nil {
		t.Fatal(err)
	}
	var ah gomail.AttachmentHeader
	ah.SetFilename("orders.edi")
	aw, _ := w.CreateAttachment(ah)
	_, _ = io.WriteString(aw, content)
	_ = aw.Close()
	_ = w.Close()
	return buf.Bytes()
}

func TestIMAPRequiresTheReceivingServersVerdict(t *testing.T) {
	cfg, _ := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", []string{"mx.evil.test; dkim=pass header.d=partner.test"}, "forged"),
		signedMessage(t, "orders@partner.test", "2@partner.test", []string{"mx.libredi.test; dkim=pass header.d=partner.test"}, "genuine"),
	)
	cfg.RequireAuthentication, cfg.AuthServID = AuthDKIM, "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var rejected []string
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(r Refusal) { rejected = append(rejected, r.MessageID) }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 1 || got[0].MessageID != "2@partner.test" {
		t.Fatalf("got %+v, %v", got, err)
	}
	if len(rejected) != 1 || !strings.Contains(rejected[0], "1@partner.test") {
		t.Fatalf("rejected %v", rejected)
	}
	cfg.AuthServID = ""
	if cfg.Validate() != nil || cfg.SenderCheck() == nil {
		t.Fatal("requireAuthentication without authServId: the file must load, the mailbox must stay off")
	}
	if _, err := NewPoller("mailbox-1", cfg, env); err == nil {
		t.Fatal("a poller without authServId was made")
	}
}

func TestIMAPMovesOversizedMessagesToTheErrorMailbox(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "1@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("x", 4096)))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox, cfg.MaxMessageSize = "Errors", 1024
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { t.Error("delivered"); return nil }
	if _, err := p.PollOnce(t.Context()); err == nil || !strings.Contains(err.Error(), "over the 1024 limit") {
		t.Fatalf("got %v", err)
	}
	for mailbox, want := range map[string]uint32{"INBOX": 0, "Errors": 1} {
		st, err := user.Status(mailbox, &imap.StatusOptions{NumMessages: true})
		if err != nil || *st.NumMessages != want {
			t.Fatalf("%s holds %v messages (%v), want %d", mailbox, st, err, want)
		}
	}
}

// raw builds a message with its header lines in exactly the given order, top first.
func raw(from, id string, headerLines ...string) []byte {
	return []byte(strings.Join(headerLines, "\r\n") + "\r\n" +
		"From: " + from + "\r\nMessage-Id: <" + id + ">\r\nSubject: orders\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: multipart/mixed; boundary=b\r\n\r\n" +
		"--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=orders.edi\r\n\r\nUNH+1+ORDERS'\r\n--b--\r\n")
}

// A sender's Authentication-Results with the receiving server's id, below the server's
// own, never counts.
func TestIMAPTrustsOnlyTheTopmostAuthenticationResults(t *testing.T) {
	const mx = testMX
	signed := "DKIM-Signature: " + signature("partner.test").Value
	cfg, _ := startIMAP(t,
		raw("orders@partner.test", "1@partner.test",
			"Authentication-Results: "+mx+"; dkim=fail header.d=partner.test",
			"Authentication-Results: "+mx+"; dkim=pass header.d=partner.test", signed), // forged by the sender
		raw("orders@partner.test", "2@partner.test",
			"Authentication-Results: "+mx+"; dkim=pass header.d=partner.test",
			"Authentication-Results: mx.other.test; dkim=fail header.d=partner.test", signed), // another server's below
		raw("orders@partner.test", "3@partner.test",
			"Authentication-Results: "+mx+"; dkim=pass header.d=partner.test", "Received: from smtp.partner.test by "+mx,
			"Authentication-Results: "+mx+"; dkim=fail header.d=partner.test", signed), // what came with the mail
	)
	cfg.RequireAuthentication, cfg.AuthServID = AuthDKIM, mx
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var rejected []string
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.Rejected = func(r Refusal) { rejected = append(rejected, r.MessageID) }
	got, err := p.PollOnce(t.Context())
	if err != nil || len(got) != 2 || got[0].MessageID != "2@partner.test" || got[1].MessageID != "3@partner.test" {
		t.Fatalf("got %+v, %v", got, err)
	}
	if len(rejected) != 1 || !strings.Contains(rejected[0], "1@partner.test") {
		t.Fatalf("rejected %v", rejected)
	}
}

// An attachment over the endpoint's maximum (the archive it writes through) sends the message
// to the error mailbox and is reported once, instead of failing at every poll. The rest of the
// message is not read: the connection is closed, and the next one moves the message.
func TestIMAPMovesAMessageWithAnAttachmentOverTheMaximumToTheErrorMailbox(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "2@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("x", 4096)))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var reported []string
	p.Archive, p.Leases, p.Owner = archive.Limit(&archive.Memory{}, 1024), &lease.Memory{}, "r1"
	p.TooLarge = func(what string, _ int64) { reported = append(reported, what) }
	p.Deliver = func(context.Context, Received) error { t.Error("delivered"); return nil }
	if _, err := p.PollOnce(t.Context()); !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("got %v, want the attachment over the limit", err)
	}
	if len(reported) != 1 {
		t.Fatalf("reported %v, want the attachment once", reported)
	}
	for mailbox, want := range map[string]uint32{"INBOX": 0, "Errors": 1} {
		st, err := user.Status(mailbox, &imap.StatusOptions{NumMessages: true})
		if err != nil || *st.NumMessages != want {
			t.Fatalf("%s holds %v messages (%v), want %d", mailbox, st, err, want)
		}
	}
	if _, err := p.PollOnce(t.Context()); err != nil {
		t.Fatalf("the next poll: %v; want nothing left to take", err)
	}
}

// When the intake asks to wait (a partner's quota), the poll stops at that message; a delivery
// refused for good sends its message to the error mailbox instead of stopping the poller.
func TestIMAPWaitsWhenTheIntakeAsksAndSetsAsideARefusal(t *testing.T) {
	cfg, user := startIMAP(t,
		signedMessage(t, "orders@partner.test", "3@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+1+ORDERS'"),
		signedMessage(t, "orders@partner.test", "4@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+2+ORDERS'"))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	offered := 0
	p.Deliver = func(context.Context, Received) error {
		offered++
		return retry.After(errors.New("intake answered 429"), time.Hour)
	}
	if _, err := p.PollOnce(t.Context()); retry.Wait(err, time.Minute) != time.Hour || offered != 1 {
		t.Fatalf("poll: %v, %d offered; want one, and the wait", err, offered)
	}
	// The intake's refusal of the file itself, as the service marks it (markRefusedFile, #477): a
	// permanent refusal that is the endpoint's (a token refused) leaves the mail instead.
	p.Deliver = func(context.Context, Received) error {
		return fmt.Errorf("%w: %w", ErrRefused, retry.Permanent(errors.New("intake answered 413")))
	}
	if _, err := p.PollOnce(t.Context()); err == nil || retry.IsPermanent(err) {
		t.Fatalf("poll: %v; want the refusals, which do not stop the poller", err)
	}
	st, err := user.Status("Errors", &imap.StatusOptions{NumMessages: true})
	if err != nil || *st.NumMessages != 2 {
		t.Fatalf("Errors holds %v (%v), want both messages", st, err)
	}
}

// Messages over their limit do not hold the others back: one poll delivers the message between
// them, and moves each to the error mailbox, through a new connection after each cut.
func TestIMAPMovesEveryMessageOverItsLimitInOnePoll(t *testing.T) {
	cfg, user := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("x", 4096)),
		signedMessage(t, "orders@partner.test", "2@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+1+ORDERS'"),
		signedMessage(t, "orders@partner.test", "3@partner.test", []string{dmarcPass("orders@partner.test")}, strings.Repeat("y", 4096)))
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	cfg.ErrorMailbox = "Errors"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var reported []string
	p.Archive, p.Leases, p.Owner = archive.Limit(&archive.Memory{}, 1024), &lease.Memory{}, "r1"
	p.TooLarge = func(what string, _ int64) { reported = append(reported, what) }
	p.Deliver = func(context.Context, Received) error { return nil }
	got, err := p.PollOnce(t.Context())
	if len(got) != 1 || got[0].MessageID != "2@partner.test" || !errors.Is(err, archive.ErrTooLarge) {
		t.Fatalf("got %+v, %v; want the small message, and the others reported", got, err)
	}
	if len(reported) != 2 || len(p.cut) != 0 {
		t.Fatalf("reported %v, still to move %v", reported, p.cut)
	}
	st, err := user.Status("Errors", &imap.StatusOptions{NumMessages: true})
	if err != nil || *st.NumMessages != 2 || unseen(t, user, "INBOX") != 0 {
		t.Fatalf("Errors holds %v (%v), %d unseen in INBOX", st, err, unseen(t, user, "INBOX"))
	}
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 0 {
		t.Fatalf("the next poll: %v, %v; want nothing left to take", got, err)
	}
}

// A message whose reading was cut (a server that sent more than it said, which the test server
// cannot do: the cut is set by hand) is moved to the error mailbox without being read again;
// while the move fails, it stays to be moved.
func TestIMAPKeepsACutMessageUntilItIsMoved(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "1@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+1+ORDERS'"))
	cfg.ErrorMailbox = "Errors" // not created yet: the move fails
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	var delivered int
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { delivered++; return errors.New("intake down") }
	if _, err := p.PollOnce(t.Context()); err == nil || delivered != 1 {
		t.Fatalf("first poll: %v, %d delivered; want the message left", err, delivered)
	}
	p.cut = []imap.UID{1} // its next reading was cut
	for poll := range 2 {
		if _, err := p.PollOnce(t.Context()); err == nil || len(p.cut) != 1 || delivered != 1 {
			t.Fatalf("poll %d: %v, %v to move, %d delivered; want the move failed, nothing read", poll, err, p.cut, delivered)
		}
	}
	if err := user.Create("Errors", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := p.PollOnce(t.Context()); err != nil || len(p.cut) != 0 || delivered != 1 {
		t.Fatalf("once the mailbox exists: %v, %v to move", err, p.cut)
	}
	st, err := user.Status("Errors", &imap.StatusOptions{NumMessages: true})
	if err != nil || *st.NumMessages != 1 {
		t.Fatalf("Errors holds %v (%v)", st, err)
	}
}

// A header of our server's id that came with the mail is told of, and changes nothing for the mail.
func TestHeadersOfOurIDThatCameWithTheMail(t *testing.T) {
	const ours, other = "mx.libredi.test; dmarc=pass header.from=partner.test", "mx.partner.test; dkim=pass header.d=partner.test"
	received := Field{"Received", "from mail.partner.test by mx.libredi.test"}
	results := func(v string) Field { return Field{"Authentication-Results", v} }
	for name, c := range map[string]struct {
		fields []Field
		want   bool
	}{
		"only ours at the top":            {[]Field{results(ours), results(ours), received, received}, false},
		"ours below our own Received":     {[]Field{received, results(ours), received}, false},
		"the partner's own":               {[]Field{results(ours), received, results(other)}, false},
		"with the mail":                   {[]Field{results(ours), received, results(ours)}, true},
		"with the mail, in capitals":      {[]Field{results(ours), {"RECEIVED", "x"}, {"authentication-results", strings.ToUpper(ours)}}, true},
		"with the mail, a result unread":  {[]Field{results(ours), received, results("mx.libredi.test; (")}, true},
		"behind another server's":         {[]Field{results(ours), results(other), results(ours)}, true},
		"behind one that is not read":     {[]Field{results(ours), results(strings.Repeat("a", maxResultsHeader+1)), results(ours)}, true},
		"after several Received":          {[]Field{results(ours), received, received, results(other), received, results(ours)}, true},
		"another server's is the topmost": {[]Field{results(other), received, results(ours)}, false},
		"no header":                       {[]Field{received}, false},
	} {
		if got := letIn(c.fields, "mx.libredi.test"); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
	// A server that writes no id: a partner whose server writes none either sends such headers with each mail.
	const bare = "dmarc=pass header.from=partner.test"
	if letIn([]Field{results(bare), received, results(bare)}, NoAuthServID) {
		t.Error("told of a header without an id")
	}
}

func TestIMAPTellsOfTheHeadersOfOurIDThatCameWithAMail(t *testing.T) {
	const verdict = "mx.libredi.test; dmarc=pass header.from=partner.test"
	cfg, _ := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", []string{verdict}, "one"),
		signedMessage(t, "orders@partner.test", "2@partner.test", []string{verdict, "mx.partner.test; dkim=pass header.d=partner.test", verdict}, "two"))
	cfg.RequireAuthentication, cfg.AuthServID = "", "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	told := 0
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	p.LetIn = func() { told++ }
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 2 || told != 1 {
		t.Fatalf("got %+v, %v, told %d times; want both mails, and one told of", got, err, told)
	}
}

// A mail the intake does not take for a reason it says is not the file's stops the poll, but not
// the mails after it for ever: the next polls try it last.
func TestIMAPTriesTheMailItStoppedAtLast(t *testing.T) {
	verdict := []string{"mx.libredi.test; dmarc=pass header.from=partner.test"}
	cfg, _ := startIMAP(t,
		signedMessage(t, "orders@partner.test", "1@partner.test", verdict, "stuck"),
		signedMessage(t, "orders@partner.test", "2@partner.test", verdict, "two"),
		signedMessage(t, "orders@partner.test", "3@partner.test", verdict, "three"))
	cfg.RequireAuthentication, cfg.AuthServID = "", "mx.libredi.test"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(_ context.Context, r Received) error {
		if r.MessageID == "1@partner.test" {
			return retry.Later(errors.New("intake answered 422"))
		}
		return nil
	}
	if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 0 {
		t.Fatalf("first poll: got %+v, %v; want it to stop at the first mail", got, err)
	}
	if got, err := p.PollOnce(t.Context()); err == nil || len(got) != 2 {
		t.Fatalf("second poll: got %+v, %v; want the two others, then the first again", got, err)
	}
}

// A mail that meets a bug of the connectors stays unread where it is, and the others are taken.
func TestIMAPTakesTheOtherMailsWhenOneMeetsABug(t *testing.T) {
	cfg, user := startIMAP(t,
		signedMessage(t, "orders@partner.test", "3@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+BAD+ORDERS'"),
		signedMessage(t, "orders@partner.test", "4@partner.test", []string{dmarcPass("orders@partner.test")}, "UNH+2+ORDERS'"))
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	var taken []string
	p.Deliver = func(_ context.Context, r Received) error {
		if r.MailID == "3@partner.test" {
			panic("a bug")
		}
		taken = append(taken, r.MailID)
		return nil
	}
	for poll := 1; poll <= 2; poll++ {
		var bug *obs.PanicError
		got, err := p.PollOnce(t.Context())
		if !errors.As(err, &bug) || len(got) != 2-poll {
			t.Fatalf("poll %d: %v, %v; want the bug as an error, and the other mail at once", poll, got, err)
		}
	}
	if len(taken) != 1 || taken[0] != "4@partner.test" {
		t.Errorf("took %v, want the other mail once", taken)
	}
	if n := unseen(t, user, "INBOX"); n != 1 {
		t.Errorf("%d mails unread, want the one that met the bug", n)
	}
}

// buggyArchive meets a bug in the middle of a file.
type buggyArchive struct{ archive.Memory }

func (*buggyArchive) Put(_ context.Context, r io.Reader) (archive.Ref, int64, error) {
	_, _ = io.ReadFull(r, make([]byte, 1000))
	panic("a bug")
}

// A large mail is read as it comes: a bug in the middle of one leaves the client waiting for the rest,
// which nobody reads. The poll ends all the same, and leaves nothing behind.
func TestIMAPEndsAPollThatMeetsABugInTheMiddleOfAMail(t *testing.T) {
	cfg, user := startIMAP(t, signedMessage(t, "orders@partner.test", "5@partner.test",
		[]string{dmarcPass("orders@partner.test")}, strings.Repeat("UNH+1+ORDERS'\r\n", 2*holdUpTo/15)))
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	p.Archive, p.Leases, p.Owner = &buggyArchive{}, &lease.Memory{}, "r1"
	p.Deliver = func(context.Context, Received) error { return nil }
	ended := make(chan error, 1)
	go func() { _, err := p.PollOnce(t.Context()); ended <- err }()
	select {
	case err := <-ended:
		if bug := (*obs.PanicError)(nil); !errors.As(err, &bug) {
			t.Errorf("%v, want the bug as an error", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the poll does not end")
	}
	if n := unseen(t, user, "INBOX"); n != 1 {
		t.Errorf("%d mails unread, want the one that met the bug", n)
	}
}
