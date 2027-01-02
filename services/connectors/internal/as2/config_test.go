package as2

import (
	"strings"
	"testing"
)

// The api checks the same settings when they are written (services/api/src/configuration/as2.test.ts has
// the same cases): what it takes, the connectors take, or an endpoint would be accepted and never work.
func TestSettingsAreTheOnesTheApiTakes(t *testing.T) {
	cases := map[string]struct {
		change func(*Settings)
		want   string // a part of the error, or empty
	}{
		"as they are":                  {func(*Settings) {}, ""},
		"a port, a path and a query":   {func(s *Settings) { s.URL = "https://as2.acme.example:8443/in%20box?a=b" }, ""},
		"no address":                   {func(s *Settings) { s.URL = "" }, "url must be"},
		"http":                         {func(s *Settings) { s.URL = "http://as2.acme.example/" }, "allowHttp"},
		"http, allowed":                {func(s *Settings) { s.URL, s.AllowHTTP = "http://erp.internal/as2", true }, ""},
		"another protocol":             {func(s *Settings) { s.URL, s.AllowHTTP = "ftp://as2.acme.example/", true }, "url must be"},
		"credentials":                  {func(s *Settings) { s.URL = "https://user:word@as2.acme.example/" }, "credentials"},
		"a fragment":                   {func(s *Settings) { s.URL = "https://as2.acme.example/#in" }, "fragment"},
		"not written out":              {func(s *Settings) { s.URL = "https:as2.acme.example" }, "url must be"},
		"a stray %":                    {func(s *Settings) { s.URL = "https://as2.acme.example/%zz" }, "url must be"},
		"an address for the receipts":  {func(s *Settings) { s.ReceiptURL = "http://receipts.acme.example/" }, "receiptUrl"},
		"the same identifier twice":    {func(s *Settings) { s.AS2To = s.AS2From }, "must differ"},
		"a quote in an identifier":     {func(s *Settings) { s.AS2From = `A"B` }, "as2From"},
		"a variable as an identifier":  {func(s *Settings) { s.AS2From = "$properties.x$" }, "as2From"},
		"a percentage as one":          {func(s *Settings) { s.AS2To = "%ACME%" }, "as2To"},
		"a space at the end of one":    {func(s *Settings) { s.AS2To = "ACME " }, "as2To"},
		"an identifier that is long":   {func(s *Settings) { s.AS2To = strings.Repeat("x", 129) }, "as2To"},
		"an old encryption":            {func(s *Settings) { s.Encryption = "3des" }, "encryption"},
		"an old signature":             {func(s *Settings) { s.Signature = "sha1" }, "signature"},
		"a receipt of another kind":    {func(s *Settings) { s.Receipt = "maybe" }, "receipt must be"},
		"a header in the content type": {func(s *Settings) { s.ContentType = "application/EDIFACT\r\nX: y" }, "contentType"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			s := Settings{URL: "https://as2.acme.example/in", AS2From: "LIBREDI", AS2To: "ACME"}
			c.change(&s)
			err := s.Validate()
			if c.want == "" && err != nil || c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)) {
				t.Errorf("Validate() = %v, want %q", err, c.want)
			}
		})
	}
}
