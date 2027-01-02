package as2

import (
	"encoding/xml"
	"errors"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

var testAddresses = Addresses{Public: "https://edi.example.org/as2", Relay: "http://connectors:8090"}

func render(t *testing.T, c Configuration) Rendered {
	t.Helper()
	r, err := Render(c, testAddresses, testNow)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func partnerships(t *testing.T, r Rendered) map[string]xmlPartnership {
	t.Helper()
	var all xmlPartnerships
	if err := xml.Unmarshal(r.Files["partnerships.xml"], &all); err != nil {
		t.Fatal(err)
	}
	found := map[string]xmlPartnership{}
	for _, p := range all.Partnerships {
		found[p.Name] = p
	}
	return found
}

func attribute(p xmlPartnership, name string) string {
	for _, a := range p.Attributes {
		if a.Name == name {
			return a.Value
		}
	}
	return ""
}

func TestRenderGivesAPartnershipEachWay(t *testing.T) {
	ours, theirs := held(t, 0, "test", "LIBREDI", StateCurrent, true), held(t, 1, "test", "ACME", StateCurrent, false)
	r := render(t, Configuration{Endpoints: []Endpoint{testEndpoint()}, Certificates: []Certificate{ours, theirs}})
	if len(r.Problems) != 0 || !r.Ready["12"] {
		t.Fatalf("problems %v, ready %v", r.Problems, r.Ready)
	}
	got := partnerships(t, r)
	out, in := got["12-out"], got["12-in"]
	if out.Sender.ID != "LIBREDI" || out.Receiver.ID != "ACME" || out.Sender.Alias != ours.Alias() || out.Receiver.Alias != theirs.Alias() {
		t.Errorf("out: %+v", out)
	}
	if out.Sender.Endpoint != "12" || out.Receiver.Endpoint != "12" || out.Poller == nil {
		t.Errorf("the gateway cannot find the partnership of a file to send: %+v", out)
	}
	if in.Sender.ID != "ACME" || in.Receiver.ID != "LIBREDI" || in.Receiver.Endpoint != "12" || in.Poller != nil {
		t.Errorf("in: %+v", in)
	}
	for name, want := range map[string]string{
		// The address of the partner is the relay's business: the gateway never sees it.
		"as2_url": "http://connectors:8090/send/12", "encrypt": "aes256", "sign": "sha-256",
		"as2_mdn_options": "signed-receipt-protocol=required, pkcs7-signature; signed-receipt-micalg=required, sha-256",
		"content_type":    "application/EDIFACT", "as2_receipt_option": "", "compression_type": "",
	} {
		if got := attribute(out, name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if attribute(in, "require_encryption") != "true" || attribute(in, "mdn_relay") != "http://connectors:8090/receipt/12" {
		t.Errorf("in: %v", in.Attributes)
	}
	files := slices.Sorted(maps.Keys(r.Files))
	want := []string{"certificates/" + ours.Alias() + ".key", "certificates/" + ours.Alias() + ".pem", "certificates/" + theirs.Alias() + ".pem", "partnerships.xml"}
	slices.Sort(want)
	if !slices.Equal(files, want) {
		t.Errorf("files %v, want %v", files, want)
	}
	if strings.Contains(string(r.Files["partnerships.xml"]), "acme.example") {
		t.Error("the partner's address is in what the gateway reads")
	}
}

func TestRenderFollowsTheSettings(t *testing.T) {
	e := testEndpoint()
	e.Settings.Receipt, e.Settings.Compress, e.Settings.Encryption, e.Settings.Signature = ReceiptAsync, true, "aes128", "sha512"
	e.Settings.AcceptUnencrypted, e.Settings.ContentType = true, "application/xml"
	// Characters that mean something in XML, in OpenAS2's own formats, or nothing at all.
	e.Settings.AS2From, e.Settings.AS2To = `OURS & <co>, a=b;c`, "ACME'S STATION"
	got := partnerships(t, render(t, Configuration{Endpoints: []Endpoint{e}, Certificates: []Certificate{
		held(t, 0, "test", e.Settings.AS2From, StateCurrent, true), held(t, 1, "test", e.Settings.AS2To, StateCurrent, false)}}))
	out := got["12-out"]
	if out.Sender.ID != e.Settings.AS2From || out.Receiver.ID != e.Settings.AS2To {
		t.Errorf("identifiers changed on the way: %q, %q", out.Sender.ID, out.Receiver.ID)
	}
	for name, want := range map[string]string{"as2_receipt_option": "https://edi.example.org/as2/receipts", "compression_type": "ZLIB",
		"encrypt": "aes128", "sign": "sha-512", "content_type": "application/xml"} {
		if got := attribute(out, name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if !strings.HasSuffix(attribute(out, "as2_mdn_options"), "required, sha-512") || attribute(got["12-in"], "require_encryption") != "" {
		t.Errorf("out %v, in %v", out.Attributes, got["12-in"].Attributes)
	}
}

func TestRenderLeavesOutWhatCannotExchange(t *testing.T) {
	ours, theirs := held(t, 0, "test", "LIBREDI", StateCurrent, true), held(t, 1, "test", "ACME", StateCurrent, false)
	both := []Certificate{ours, theirs}
	unreadable := ours
	unreadable.Key, unreadable.Err = nil, errors.New("the private key does not open")
	otherEnvironment := ours
	otherEnvironment.Environment = "production"
	for name, c := range map[string]struct {
		change       func(e *Endpoint)
		certificates []Certificate
		code         string // empty: left out without a word
	}{
		"disabled":                         {func(e *Endpoint) { e.Active = false }, both, ""},
		"no partner":                       {func(e *Endpoint) { e.Partner = "" }, both, ProblemNoPartner},
		"a name no job can give":           {func(e *Endpoint) { e.Name = "ACME AS2" }, both, ProblemSettings},
		"settings that do not read":        {func(e *Endpoint) { e.settingsErr = errors.New("x") }, both, ProblemSettings},
		"http":                             {func(e *Endpoint) { e.Settings.URL = "http://as2.acme.example/" }, both, ProblemSettings},
		"none of ours":                     {func(*Endpoint) {}, []Certificate{theirs}, ProblemNoCertificate},
		"ours without its key":             {func(*Endpoint) {}, []Certificate{unreadable, theirs}, ProblemKey},
		"ours is another environment's":    {func(*Endpoint) {}, []Certificate{otherEnvironment, theirs}, ProblemNoCertificate},
		"none of the partner":              {func(*Endpoint) {}, []Certificate{ours}, ProblemPartnerCertificate},
		"the partner's has a key, so ours": {func(*Endpoint) {}, []Certificate{ours, held(t, 1, "test", "ACME", StateCurrent, true)}, ProblemPartnerCertificate},
	} {
		t.Run(name, func(t *testing.T) {
			bad, good := testEndpoint(), testEndpoint()
			c.change(&bad)
			// Another endpoint, in order, is never stopped by it.
			good.ID, good.Name, good.Settings.AS2From, good.Settings.AS2To = "9", "other", "US", "THEM"
			r := render(t, Configuration{Endpoints: []Endpoint{bad, good}, Certificates: append(slices.Clone(c.certificates),
				held(t, 2, "test", "US", StateCurrent, true), held(t, 3, "test", "THEM", StateCurrent, false))})
			if r.Ready["12"] || !r.Ready["9"] || len(partnerships(t, r)) != 2 {
				t.Errorf("ready: %v", r.Ready)
			}
			var codes []string
			for _, p := range r.Problems {
				codes = append(codes, p.Code)
			}
			if want := slices.DeleteFunc([]string{c.code}, func(s string) bool { return s == "" }); !slices.Equal(codes, want) {
				t.Errorf("problems %v, want %v", r.Problems, want)
			}
		})
	}
}

func TestARotationNeedsNoAgreedMoment(t *testing.T) {
	ended := func(n int, state string, ours bool) Certificate {
		k := held(t, n, "test", "X", state, ours)
		k.X509 = certificate(t, n, "X", testNow.AddDate(-2, 0, 0), testNow.AddDate(0, 0, -1))
		return k
	}
	notYet := held(t, 3, "test", "X", StateNext, false)
	notYet.X509 = certificate(t, 3, "X", testNow.AddDate(0, 0, 1), testNow.AddDate(1, 0, 0))
	current, next, previous := held(t, 0, "test", "X", StateCurrent, false), held(t, 1, "test", "X", StateNext, false), held(t, 2, "test", "X", StatePrevious, false)
	for name, c := range map[string]struct {
		held         []Certificate
		first, other *Certificate
	}{
		"one":                                    {[]Certificate{current}, &current, nil},
		"before the change, the next one too":    {[]Certificate{current, next}, &current, &next},
		"after it, the previous one too":         {[]Certificate{previous, current}, &current, &previous},
		"the current one expired: the other":     {[]Certificate{ended(0, StateCurrent, false), next}, &next, nil},
		"the previous one expired: no more":      {[]Certificate{current, ended(2, StatePrevious, false)}, &current, nil},
		"the next one is not valid yet":          {[]Certificate{current, notYet}, &current, nil},
		"only an expired one: used all the same": {[]Certificate{ended(0, StateCurrent, false)}, nil, nil},
	} {
		t.Run(name, func(t *testing.T) {
			first, other, err := choose(c.held, false, testNow)
			if err != nil {
				t.Fatal(err)
			}
			if c.first != nil && !first.X509.Equal(c.first.X509) || c.first == nil && !first.X509.Equal(c.held[0].X509) {
				t.Errorf("first: %s", first.State)
			}
			if (other == nil) != (c.other == nil) || other != nil && !other.X509.Equal(c.other.X509) {
				t.Errorf("other: %+v", other)
			}
		})
	}
	if _, _, err := choose([]Certificate{next}, false, testNow); err == nil {
		t.Error("a next certificate is used before anyone made it the current one")
	}
}

func TestVersionsAreTheSameOnEveryReplicaAndNeverChange(t *testing.T) {
	c := Configuration{Endpoints: []Endpoint{testEndpoint()}, Certificates: []Certificate{
		held(t, 0, "test", "LIBREDI", StateCurrent, true), held(t, 1, "test", "ACME", StateCurrent, false)}}
	one, two := render(t, c), render(t, c)
	if one.Version != two.Version {
		t.Fatal("the same configuration has two versions")
	}
	f := folders(t)
	if changed, err := one.Write(t.Context(), f); err != nil || !changed {
		t.Fatalf("first write: %v, %v", changed, err)
	}
	if changed, err := two.Write(t.Context(), f); err != nil || changed {
		t.Errorf("the same version written again: %v, %v", changed, err)
	}
	var versions []string
	for i := range 5 {
		c.Endpoints[0].Settings.ContentType = "application/x-" + strings.Repeat("a", i+1)
		r := render(t, c)
		if _, err := r.Write(t.Context(), f); err != nil {
			t.Fatal(err)
		}
		versions = append(versions, r.Version)
		current, err := readSmall(filepath.Join(f.Config, "current"))
		if err != nil || strings.TrimSpace(string(current)) != r.Version {
			t.Fatalf("current is %q, %v", current, err)
		}
	}
	// The gateway may still be reading the one before: all stay for a while, then the current one only, as
	// each holds private keys, one of a certificate removed since perhaps.
	if err := prune(f.Config, time.Now()); err != nil {
		t.Fatal(err)
	}
	if left := listed(t, f.Config); len(left) != 6+1 {
		t.Errorf("at once: %v", left)
	}
	if err := prune(f.Config, time.Now().Add(versionKept+time.Minute)); err != nil {
		t.Fatal(err)
	}
	if left := listed(t, f.Config); !slices.Equal(left, []string{"current", versions[4]}) && !slices.Equal(left, []string{versions[4], "current"}) {
		t.Errorf("later: %v, want %s and current", left, versions[4])
	}
}
