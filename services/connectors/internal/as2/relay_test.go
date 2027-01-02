package as2

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
)

// relayTest is a relay between the test, as the gateway, and a partner's server.
func relayTest(t *testing.T, partner http.HandlerFunc, change func(*Endpoint)) (*Relay, *httptest.Server) {
	t.Helper()
	server := httptest.NewServer(partner)
	t.Cleanup(server.Close)
	e := testEndpoint()
	e.Settings.URL, e.Settings.AllowHTTP = server.URL+"/as2?station=1", true
	if change != nil {
		change(&e)
	}
	return &Relay{Token: func() string { return testToken }, Folders: folders(t), Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Client: NewClient(),
		Endpoint: func(id string) (Endpoint, bool) { return e, id == e.ID }}, server
}

func allowLoopback(t *testing.T) {
	t.Helper()
	policy, err := egress.ParseAllow([]string{"127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	egress.SetDefault(policy)
	t.Cleanup(egress.Reset)
}

const testToken = "00112233445566778899aabbccddeeff"

func post(r *Relay, target, body string, headers map[string]string) *httptest.ResponseRecorder {
	q := httptest.NewRequest(http.MethodPost, "/"+testToken+target, strings.NewReader(body))
	for k, v := range headers {
		q.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, q)
	return w
}

func relayed(t *testing.T, r *Relay) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(r.Folders.relayed(), testKey[:32]))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(b)
}

func TestTheRelayCarriesAMessageAsItIs(t *testing.T) {
	allowLoopback(t)
	message := strings.Repeat("\x00\x01binary", 1000)
	r, _ := relayTest(t, func(w http.ResponseWriter, q *http.Request) {
		body, _ := io.ReadAll(q.Body)
		if string(body) != message || q.ContentLength != int64(len(message)) || q.URL.RequestURI() != "/as2?station=1" {
			t.Errorf("the partner got %d bytes (announced %d) at %s", len(body), q.ContentLength, q.URL.RequestURI())
		}
		if q.Header.Get("AS2-From") != `"OURS 1"` || q.Header.Get("Content-Type") != "application/pkcs7-mime" || q.Header.Get("TE") != "" {
			t.Errorf("headers: %v", q.Header)
		}
		w.Header().Set("Content-Type", "multipart/signed; boundary=b")
		w.Header().Set("AS2-From", "ACME")
		_, _ = w.Write([]byte("the receipt"))
	}, nil)
	w := post(r, "/send/12", message, map[string]string{"AS2-From": `"OURS 1"`, "Content-Type": "application/pkcs7-mime",
		"TE": "trailers", "Connection": "close, TE", "Message-ID": "<" + testKey[:32] + "@libredi>"})
	if w.Code != 200 || w.Body.String() != "the receipt" || w.Header().Get("AS2-From") != "ACME" || !strings.HasPrefix(w.Header().Get("Content-Type"), "multipart/signed") {
		t.Errorf("the gateway got %d %q %v", w.Code, w.Body, w.Header())
	}
	if got := relayed(t, r); got != relayDone {
		t.Errorf("noted %q", got)
	}
}

func TestTheRelaySaysWhyAPartnerWasNotReached(t *testing.T) {
	id := map[string]string{"Message-ID": "<" + testKey[:32] + "@libredi>"}
	moved := false
	for name, c := range map[string]struct {
		allow   bool
		partner http.HandlerFunc
		change  func(*Endpoint)
		status  int
		word    string
	}{
		"an internal address": {false, func(http.ResponseWriter, *http.Request) { t.Error("reached") }, nil, 502, relayForbidden},
		"an error of its own": {true, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }, nil, 503, "HTTP 503"},
		"a redirect, which is not followed": {true, func(w http.ResponseWriter, q *http.Request) {
			moved = moved || q.URL.Path == "/elsewhere"
			http.Redirect(w, q, "/elsewhere", http.StatusTemporaryRedirect)
		}, nil, 307, "HTTP 307"},
		"an answer without an end": {true, func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(bytes.Repeat([]byte("x"), maxAnswer+1))
		}, nil, 502, relayUnreachable},
		"nobody there": {true, nil, func(e *Endpoint) { e.Settings.URL = "http://127.0.0.1:1/" }, 502, relayUnreachable},
	} {
		t.Run(name, func(t *testing.T) {
			if c.allow {
				allowLoopback(t)
			} else {
				egress.SetDefault(egress.Policy{})
				t.Cleanup(egress.Reset)
			}
			r, _ := relayTest(t, c.partner, c.change)
			if w := post(r, "/send/12", "x", id); w.Code != c.status {
				t.Errorf("the gateway got %d, want %d", w.Code, c.status)
			}
			if got := relayed(t, r); got != c.word {
				t.Errorf("noted %q, want %q", got, c.word)
			}
		})
	}
	if moved {
		t.Error("the redirect was followed")
	}
}

func TestACertificateThatIsNotTrustedIsNotSentTo(t *testing.T) {
	allowLoopback(t)
	reached := false
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	defer server.Close()
	server.Config.ErrorLog = slog.NewLogLogger(slog.NewTextHandler(io.Discard, nil), slog.LevelError)
	r, _ := relayTest(t, nil, func(e *Endpoint) { e.Settings.URL = server.URL })
	var told error
	r.Refused = func(_ Endpoint, err error) { told = err }
	if w := post(r, "/send/12", "x", map[string]string{"Message-ID": testKey[:32] + "@libredi"}); w.Code != 502 || reached || told == nil {
		t.Errorf("status %d, reached %v, told %v", w.Code, reached, told)
	}
	if got := relayed(t, r); got != relayUntrusted {
		t.Errorf("noted %q", got)
	}
}

// A message names where its receipt goes: it goes there only when it is the partner's.
func TestAReceiptGoesToThePartnerOnly(t *testing.T) {
	allowLoopback(t)
	got := 0
	r, server := relayTest(t, func(http.ResponseWriter, *http.Request) { got++ }, func(e *Endpoint) {
		e.Settings.ReceiptURL = "https://receipts.acme.example:8443/mdn"
	})
	elsewhere := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a receipt went elsewhere") }))
	defer elsewhere.Close()
	for to, want := range map[string]int{
		server.URL + "/mdn?x=1":                 200,
		elsewhere.URL + "/mdn":                  403,
		"https://receipts.acme.example/mdn":     403, // another port
		"http://receipts.acme.example:8443/mdn": 403, // another scheme
		"http://127.0.0.1@" + elsewhere.URL[7:]: 403,
		"file:///etc/passwd":                    403,
		"":                                      403,
	} {
		if w := post(r, "/receipt/12?to="+url.QueryEscape(to), "mdn", nil); w.Code != want {
			t.Errorf("to %q: %d, want %d", to, w.Code, want)
		}
	}
	if got != 1 {
		t.Errorf("the partner got %d receipts", got)
	}
	for _, target := range []string{"/send/13", "/other/12", "/"} {
		if w := post(r, target, "x", nil); w.Code != 404 {
			t.Errorf("%s: %d", target, w.Code)
		}
	}
	if w := httptest.NewRecorder(); true {
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/"+testToken+"/send/12", nil))
		if w.Code != 404 {
			t.Errorf("GET: %d", w.Code)
		}
	}
}

// The port is on networks other containers are on too.
func TestTheRelayCarriesNothingForWhoDoesNotHaveItsToken(t *testing.T) {
	allowLoopback(t)
	r, _ := relayTest(t, func(http.ResponseWriter, *http.Request) { t.Error("the partner was reached") }, nil)
	for _, target := range []string{"/send/12", "//send/12", "/00112233445566778899aabbccddeefe/send/12", "/" + testToken + "0/send/12"} {
		w := httptest.NewRecorder()
		q := httptest.NewRequest(http.MethodPost, "http://relay"+target, strings.NewReader("x"))
		q.Header.Set("Message-ID", testKey[:32]+"@libredi")
		r.ServeHTTP(w, q)
		if w.Code != 404 {
			t.Errorf("%s: %d", target, w.Code)
		}
	}
	r.Token = func() string { return "" } // before the configuration is loaded
	q := httptest.NewRequest(http.MethodPost, "http://relay//send/12", strings.NewReader("x"))
	if w := httptest.NewRecorder(); true {
		r.ServeHTTP(w, q)
		if w.Code != 404 {
			t.Errorf("without a token: %d", w.Code)
		}
	}
	if got := relayed(t, r); got != "" {
		t.Errorf("a word on a delivery by whoever asks: %q", got)
	}
}

// Nothing was sent: the partner is not to be asked whether it has the message.
func TestTheRelaySaysThatAnEndpointIsGone(t *testing.T) {
	r, _ := relayTest(t, func(http.ResponseWriter, *http.Request) { t.Error("the partner was reached") }, func(e *Endpoint) { e.Active = false })
	if w := post(r, "/send/12", "x", map[string]string{"Message-ID": testKey[:32] + "@libredi"}); w.Code != 404 || relayed(t, r) != relayUnknown {
		t.Errorf("%d, %q", w.Code, relayed(t, r))
	}
}

func TestTheGatewayIsNotSentElsewhereByAPartner(t *testing.T) {
	allowLoopback(t)
	r, _ := relayTest(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", "http://postgres:5432/")
		w.WriteHeader(http.StatusSeeOther)
	}, nil)
	if w := post(r, "/send/12", "x", nil); w.Code != http.StatusSeeOther || w.Header().Get("Location") != "" {
		t.Errorf("%d, Location %q", w.Code, w.Header().Get("Location"))
	}
}

// What a message asks for gives the path; the host is the one the endpoint writes.
func TestTheAddressOfAReceiptHasTheHostOfTheEndpoint(t *testing.T) {
	s := Settings{URL: "https://as2.acme.example/in", ReceiptURL: "https://receipts.acme.example:8443"}
	for asked, want := range map[string]string{
		"https://as2.acme.example/mdn?id=1&b=%2F":  "https://as2.acme.example/mdn?id=1&b=%2F",
		"HTTPS://AS2.Acme.Example.:443/a%2Fb/../c": "https://as2.acme.example/a%2Fb/../c",
		"https://receipts.acme.example:8443":       "https://receipts.acme.example:8443",
		"https://user:word@as2.acme.example/mdn":   "",
		"https://as2.acme.example/mdn#x":           "",
		"https://as2.acme.example\\@elsewhere/":    "",
		"https://as2.acme.example/a b":             "",
		"//as2.acme.example/mdn":                   "",
	} {
		if got, ours := receiptAddress(s, asked); got != want || ours != (want != "") {
			t.Errorf("%q: %q, %v; want %q", asked, got, ours, want)
		}
	}
}
