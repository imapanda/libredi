package email

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// tokenServer gives a token per request: "token-1", "token-2"... or what answer says.
type tokenServer struct {
	asked  atomic.Int64
	answer func(n int64, form url.Values) (status int, body string)
}

func (s *tokenServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	n := s.asked.Add(1)
	_ = r.ParseForm()
	status, body := http.StatusOK, fmt.Sprintf(`{"token_type":"Bearer","expires_in":3599,"access_token":"token-%d"}`, n)
	if s.answer != nil {
		status, body = s.answer(n, r.PostForm)
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

// start returns the tokens of an endpoint that asks the server for them.
func (s *tokenServer) start(t *testing.T) *tokens {
	t.Helper()
	srv := httptest.NewTLSServer(s)
	t.Cleanup(srv.Close)
	got, err := newTokens(OAuth2{TokenURL: srv.URL + "/tenant/oauth2/v2.0/token", ClientID: "client-1",
		ClientSecret: secret.Ref{Env: "CLIENT_SECRET"}, Scope: "https://mail.example/.default"}, func(string) string { return "a+b&c=d" })
	if err != nil {
		t.Fatal(err)
	}
	client := srv.Client() // which knows the certificate
	client.CheckRedirect = got.client.CheckRedirect
	got.client = client
	return got
}

func TestTokensAreAskedForOnceAndKeptWhileTheyAreGood(t *testing.T) {
	var form url.Values
	s := &tokenServer{}
	s.answer = func(n int64, f url.Values) (int, string) {
		form = f
		return 200, fmt.Sprintf(`{"token_type":"bearer","expires_in":3600,"access_token":"token-%d","ext":1}`, n)
	}
	source := s.start(t)
	now := time.Unix(1_800_000_000, 0)
	source.now = func() time.Time { return now }
	var wg sync.WaitGroup
	for range 8 { // the deliveries of an endpoint, at once
		wg.Go(func() {
			if token, _, err := source.get(t.Context()); err != nil || token != "token-1" {
				t.Errorf("%q, %v", token, err)
			}
		})
	}
	wg.Wait()
	want := url.Values{"grant_type": {"client_credentials"}, "client_id": {"client-1"}, "client_secret": {"a+b&c=d"}, "scope": {"https://mail.example/.default"}}
	if s.asked.Load() != 1 || form.Encode() != want.Encode() {
		t.Fatalf("asked %d times, %v", s.asked.Load(), form)
	}
	now = now.Add(54 * time.Minute)
	if token, fresh, _ := source.get(t.Context()); token != "token-1" || fresh {
		t.Fatalf("before its end: %q, fresh %v", token, fresh)
	}
	now = now.Add(2 * time.Minute) // five minutes before its end
	if token, fresh, _ := source.get(t.Context()); token != "token-2" || !fresh {
		t.Fatalf("near its end: %q, fresh %v", token, fresh)
	}
	source.forget("token-1") // another was made since
	if token, _, _ := source.get(t.Context()); token != "token-2" {
		t.Fatalf("a token forgotten for another: %q", token)
	}
	source.forget("token-2")
	if token, _, _ := source.get(t.Context()); token != "token-3" {
		t.Fatalf("after a refusal: %q", token)
	}
}

func TestTokenAnswersThatGiveNone(t *testing.T) {
	for name, c := range map[string]struct {
		status  int
		body    string
		want    string
		refused bool
	}{
		"a wrong secret":       {401, `{"error":"invalid_client","error_description":"AADSTS7000215: Invalid client secret of tenant 1234"}`, "invalid_client", true},
		"a wrong scope":        {400, `{"error":"invalid_scope"}`, "invalid_scope", true},
		"a refusal of another": {403, `<html>no</html>`, "status 403", true},
		"an error with a text": {400, `{"error":"Dear user, 1234"}`, "status 400", true},
		"busy":                 {400, `{"error":"temporarily_unavailable"}`, "busy", false},
		"down":                 {503, ``, "answered 503", false},
		"a redirect":           {302, ``, "answered 302", false},
		"no token":             {200, `{"token_type":"Bearer","expires_in":1}`, "no token that can be used", false},
		"not JSON":             {200, `token`, "no token that can be used", false},
		"another type":         {200, `{"token_type":"mac","access_token":"a"}`, "no token that can be used", false},
		"a token of two lines": {200, `{"token_type":"Bearer","access_token":"a\u0001\u0001user=b"}`, "no token that can be used", false},
		"a flood":              {200, `{"token_type":"Bearer","access_token":"` + strings.Repeat("a", maxTokenAnswer) + `"}`, "no token that can be used", false},
	} {
		s := &tokenServer{answer: func(int64, url.Values) (int, string) { return c.status, c.body }}
		token, _, err := s.start(t).get(t.Context())
		if token != "" || err == nil || !strings.Contains(err.Error(), c.want) || errors.As(err, new(tokenRefused)) != c.refused {
			t.Errorf("%s: %q, %v", name, token, err)
		}
		for _, private := range []string{"AADSTS", "1234", "a+b", "127.0.0.1"} {
			if strings.Contains(err.Error(), private) {
				t.Errorf("%s: the error says %q: %v", name, private, err)
			}
		}
	}
	for life, want := range map[string]time.Duration{"120": time.Minute, "0": 5 * time.Minute, `"3600"`: 55 * time.Minute, "1e99": 5 * time.Minute, "null": 5 * time.Minute} {
		s := &tokenServer{answer: func(int64, url.Values) (int, string) {
			return 200, `{"token_type":"Bearer","access_token":"a","expires_in":` + life + `}`
		}}
		source := s.start(t)
		now := time.Unix(1_800_000_000, 0)
		source.now = func() time.Time { return now }
		if _, _, err := source.get(t.Context()); err != nil || source.until.Sub(now) != want {
			t.Errorf("expires_in %s: good for %v, %v; want %v", life, source.until.Sub(now), err, want)
		}
	}
}

// A mailbox that takes a token: it is given with XOAUTH2, kept from one poll to the next, and asked for
// again when the server refuses it. A refusal does not stop the mailbox for good.
func TestIMAPLogsInWithAToken(t *testing.T) {
	var logins []string
	refuse := false
	p := scripted(t, func(_ int, command string) string {
		if response, ok := strings.CutPrefix(command, "AUTHENTICATE XOAUTH2 "); ok {
			raw, _ := base64.StdEncoding.DecodeString(response)
			logins = append(logins, string(raw))
			if refuse {
				return "NO AUTHENTICATE failed."
			}
			return "OK"
		}
		if strings.HasPrefix(command, "LOGIN") {
			t.Error("a LOGIN")
		}
		return usual(command, "")
	})
	s := &tokenServer{}
	p.tokens, p.password = s.start(t), ""
	p.Config.User = "edi@partner.test"
	poll := func(wantErr bool, token string) {
		t.Helper()
		_, err := p.PollOnce(t.Context())
		if (err != nil) != wantErr || retry.IsPermanent(err) || logins[len(logins)-1] != "user=edi@partner.test\x01auth=Bearer "+token+"\x01\x01" {
			t.Fatalf("poll: %v (permanent %v), login %q; want %s", err, retry.IsPermanent(err), logins[len(logins)-1], token)
		}
	}
	poll(false, "token-1")
	poll(false, "token-1")
	refuse = true
	poll(true, "token-1")
	refuse = false
	poll(false, "token-2")
	s.answer = func(int64, url.Values) (int, string) { return 401, `{"error":"invalid_client"}` }
	p.tokens.forget("token-2")
	n := len(logins)
	_, err := p.PollOnce(t.Context())
	var failed loginFailed
	if !errors.As(err, &failed) || retry.IsPermanent(err) || !strings.Contains(err.Error(), "invalid_client") || len(logins) != n {
		t.Fatalf("no token: %v, %d logins", err, len(logins)-n)
	}
}

// The same to send: a token taken back before its end is replaced, and one refused when it was just
// made is a refusal for good.
func TestSMTPLogsInWithAToken(t *testing.T) {
	a := &archive.Memory{}
	s := &tokenServer{}
	login := func(token string) string {
		return "AUTH XOAUTH2 " + base64.StdEncoding.EncodeToString([]byte("user=edi@libredi.test\x01auth=Bearer "+token+"\x01\x01"))
	}
	r := &relay{extensions: []string{"AUTH LOGIN XOAUTH2"}}
	snd := sender(t, r.start(t), a)
	snd.Config.User, snd.tokens = "edi@libredi.test", s.start(t)
	send := func() error {
		_, err := snd.Send(t.Context(), orders(t, a, "UNH"))
		return err
	}
	logins := func() []string {
		r.mu.Lock()
		defer r.mu.Unlock()
		var all []string
		for _, c := range r.commands {
			if strings.HasPrefix(c, "AUTH") {
				all = append(all, c)
			}
		}
		r.commands = nil
		return all
	}
	for range 2 {
		if err := send(); err != nil {
			t.Fatal(err)
		}
	}
	if got := logins(); len(got) != 2 || got[0] != login("token-1") || got[1] != got[0] {
		t.Fatalf("logins %q", got)
	}
	// Taken back: refused once, with the reason in a challenge, as these servers do.
	r.mu.Lock()
	r.answers = map[string]string{"AUTH 3": "334 eyJzdGF0dXMiOiI0MDEifQ==", "": "535 5.7.3 Authentication unsuccessful"}
	r.mu.Unlock()
	if err := send(); err != nil {
		t.Fatalf("with another token: %v", err)
	}
	if got := logins(); len(got) != 2 || got[0] != login("token-1") || got[1] != login("token-2") {
		t.Fatalf("logins %q", got)
	}
	r.mu.Lock()
	r.answers = map[string]string{"AUTH": "535 5.7.3 Authentication unsuccessful"}
	r.mu.Unlock()
	snd.tokens.forget("token-2")
	if err := send(); !errors.Is(err, ErrLogin) || !retry.IsPermanent(err) || len(logins()) != 1 {
		t.Fatalf("a new token refused: %v", err)
	}
	s.answer = func(int64, url.Values) (int, string) { return 400, `{"error":"unauthorized_client"}` }
	if err := send(); !errors.Is(err, ErrLogin) || !retry.IsPermanent(err) || !strings.Contains(err.Error(), "unauthorized_client") {
		t.Fatalf("no token for this client: %v", err)
	}
	s.answer = func(int64, url.Values) (int, string) { return 503, "" }
	if err := send(); err == nil || retry.IsPermanent(err) || errors.Is(err, ErrLogin) {
		t.Fatalf("the token server is down: %v, want to try again", err)
	}
	none := &relay{extensions: []string{"AUTH PLAIN LOGIN"}}
	snd = sender(t, none.start(t), a)
	snd.Config.User, snd.tokens = "edi@libredi.test", s.start(t)
	if err := send(); !errors.Is(err, ErrLogin) || !retry.IsPermanent(err) {
		t.Fatalf("a server that takes no token: %v", err)
	}
}

func TestOAuth2Configuration(t *testing.T) {
	good := func() IMAPConfig {
		return IMAPConfig{Server: Server{Host: "outlook.office365.com", User: "edi@partner.test", OAuth2: &OAuth2{
			TokenURL: "https://login.microsoftonline.com/t/oauth2/v2.0/token", ClientID: "c", ClientSecret: secret.Ref{Env: "S"}}},
			AllowedSenders: []string{"@partner.test"}, AuthServID: NoAuthServID}
	}
	if err := good().Validate(); err != nil {
		t.Fatal(err)
	}
	if p, err := NewPoller("m", good(), func(string) string { return "s" }); err != nil || p.tokens == nil {
		t.Fatalf("%v", err)
	}
	if _, err := NewPoller("m", good(), func(string) string { return "" }); err == nil {
		t.Fatal("no secret, no error")
	}
	for name, change := range map[string]func(*IMAPConfig){
		"a password too":    func(c *IMAPConfig) { c.Password = secret.Ref{Env: "P"} },
		"no user":           func(c *IMAPConfig) { c.User = "" },
		"a user of two":     func(c *IMAPConfig) { c.User = "a\x01auth=Bearer b" },
		"no TLS":            func(c *IMAPConfig) { c.TLS = TLSNone },
		"a token in clear":  func(c *IMAPConfig) { c.OAuth2.TokenURL = "http://login.example/token" },
		"a secret in a URL": func(c *IMAPConfig) { c.OAuth2.TokenURL = "https://a:b@login.example/token" },
		"no client":         func(c *IMAPConfig) { c.OAuth2.ClientID = "" },
		"no client secret":  func(c *IMAPConfig) { c.OAuth2.ClientSecret = secret.Ref{} },
	} {
		c := good()
		change(&c)
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	smtp := SMTPConfig{Server: good().Server, From: "edi@partner.test"}
	if err := smtp.Validate(); err != nil {
		t.Errorf("to send: %v", err)
	}
}
