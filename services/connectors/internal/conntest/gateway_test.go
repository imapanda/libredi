package conntest

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
)

// gatewayFor is a stand-in of SFTPGo's API: the answer of each method and path, "GET /retail/out" for a
// listing or a file there, and the calls it got.
type gatewayFor struct {
	mu      sync.Mutex
	answers map[string]string // "" is a 200 without text; a status, then the "error" of the answer, otherwise
	calls   []string
}

func (g *gatewayFor) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	p := r.URL.Query().Get("path")
	call := r.Method + " " + p
	if strings.Contains(p, ".libredi-test-") {
		call = r.Method + " a test file"
	}
	g.calls = append(g.calls, call)
	answer, known := g.answers[call]
	if all, ok := g.answers["*"]; ok {
		answer, known = all, true
	}
	var status int
	if _, err := fmt.Sscanf(answer, "%d ", &status); err == nil {
		w.WriteHeader(status)
		_, _ = fmt.Fprintf(w, `{"message":"/retail/secret-name.edi","error":%q}`, answer[4:])
		return
	}
	switch {
	case known:
		_, _ = w.Write([]byte(answer))
	case strings.HasSuffix(r.URL.Path, "/files") && r.Method == http.MethodGet:
		w.WriteHeader(http.StatusBadRequest) // a folder is no file
	case strings.HasSuffix(r.URL.Path, "/dirs"):
		w.WriteHeader(http.StatusNotFound)
	}
}

func TestGatewayAccount(t *testing.T) {
	const orders = `[{"name":"1.edi","mode":420},{"name":"2.edi","mode":420},{"name":".3.edi.part","mode":420},{"name":"old","mode":2147484141}]`
	folders := map[string]string{"GET /retail/in": `[]`, "GET /retail/out": orders}
	with := func(more map[string]string) map[string]string {
		all := map[string]string{}
		for _, m := range []map[string]string{folders, more} {
			for k, v := range m {
				all[k] = v
			}
		}
		return all
	}
	for name, c := range map[string]struct {
		answers  map[string]string
		endpoint string // retail-sftp when empty
		want     string // the steps that passed, then the code of the one that did not
		calls    int    // at most, when not zero
	}{
		"all is there":                 {answers: folders, want: "authentication list write "},
		"no user of the configuration": {endpoint: "globex-sftp", want: "GATEWAY_USER_UNKNOWN"},
		"two users":                    {endpoint: "twins", want: "GATEWAY_USER_SHARED"},
		"a test file the partner took": {answers: with(map[string]string{"DELETE a test file": "404 gone"}), want: "authentication list write "},
		"no out folder":                {answers: map[string]string{"GET /retail/in": orders}, want: "authentication GATEWAY_FOLDER_MISSING"},
		"no such user on the gateway":  {want: "authentication GATEWAY_FOLDER_MISSING"},
		"an account of an earlier version": {answers: with(map[string]string{"POST a test file": "403 permission denied"}),
			want: "authentication list GATEWAY_RIGHTS"},
		"a key that is refused":  {answers: map[string]string{"*": "400 the provided api key is not valid"}, want: "GATEWAY_REFUSED", calls: 1},
		"a gateway that is full": {answers: map[string]string{"*": "403 you are not allowed to connect"}, want: "GATEWAY_FULL", calls: 1},
		"an address it banned":   {answers: map[string]string{"*": "403 your ip address is blocked"}, want: "GATEWAY_BANNED", calls: 1},
		"a gateway that fails":   {answers: with(map[string]string{"POST a test file": "500 disk"}), want: "authentication list WRITE_FAILED"},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &gatewayFor{answers: c.answers}
			srv := httptest.NewServer(fake)
			defer srv.Close()
			tester := &Tester{Gateway: &Gateway{API: &sftpgateway.API{URL: srv.URL, Key: []byte("id.key"), Account: "libredi-sweeper"},
				Users: map[string][]string{"test/retail-sftp": {"retail"}, "test/twins": {"a", "b"}, "production/globex-sftp": {"globex"}}}}
			req := Request{Kind: "sftp-folder", Settings: json.RawMessage(`{}`), Name: "retail-sftp", Environment: "test", Write: true}
			if c.endpoint != "" {
				req.Name = c.endpoint
			}
			for range 2 { // again, as an operator does
				res, err := tester.Run(t.Context(), req)
				if err != nil {
					t.Fatal(err)
				}
				got := ""
				for _, s := range res.Steps {
					if s.OK {
						got += s.Step + " "
					} else {
						got += s.Code
						if s.Message == "" || strings.Contains(s.Message, "secret-name") {
							t.Errorf("the message of %s: %q", s.Code, s.Message)
						}
					}
				}
				if got != c.want || res.OK != (c.want == "authentication list write ") {
					t.Fatalf("%q, ok %v; want %q", got, res.OK, c.want)
				}
				if len(res.Steps) > 1 && res.Steps[1].OK != (res.Steps[1].FileCount != nil && *res.Steps[1].FileCount == 2) {
					t.Errorf("files for the partner: %v, want 2 once both folders are read", res.Steps[1].FileCount)
				}
			}
			if c.calls > 0 && len(fake.calls) > c.calls {
				t.Errorf("calls %v: each refusal counts against the connectors", fake.calls)
			}
			for _, call := range fake.calls {
				if strings.HasPrefix(call, "DELETE") && call != "DELETE a test file" {
					t.Errorf("deleted: %s", call)
				}
			}
			// Whatever became of the write: its answer can be lost.
			all := strings.Join(fake.calls, "\n")
			if put, removed := strings.Count(all, "POST a test file"), strings.Count(all, "DELETE a test file"); put != removed {
				t.Errorf("%d test files put, %d removed", put, removed)
			}
		})
	}
}

// Without a gateway in the configuration the test says so; what does not name the endpoint is refused.
func TestGatewayAccountWithoutAGateway(t *testing.T) {
	req := Request{Kind: "sftp-folder", Settings: json.RawMessage(`{}`), Name: "retail-sftp", Environment: "test"}
	if res, err := (&Tester{}).Run(t.Context(), req); err != nil || res.OK || res.Steps[0].Code != "GATEWAY_NOT_SET" {
		t.Errorf("without a gateway: %+v, %v", res, err)
	}
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	down := &Tester{Gateway: &Gateway{API: &sftpgateway.API{URL: srv.URL, Account: "a"}, Users: map[string][]string{"test/retail-sftp": {"retail"}}}}
	if res, err := down.Run(t.Context(), req); err != nil || res.OK || res.Steps[0].Code != "CONNECT_FAILED" {
		t.Errorf("a gateway that is stopped: %+v, %v", res, err)
	}
	// In shadow mode, no endpoint is reached: the partner would find the test file in its folder.
	asked := &gatewayFor{}
	still := httptest.NewServer(asked)
	defer still.Close()
	shadow := &Tester{Shadow: true, Gateway: &Gateway{API: &sftpgateway.API{URL: still.URL, Account: "a"}, Users: down.Gateway.Users}}
	if res, err := shadow.Run(t.Context(), req); err != nil || res.OK || res.Steps[0].Code != "SHADOW_MODE" || len(asked.calls) != 0 {
		t.Errorf("in shadow mode: %+v, %v, calls %v", res, err, asked.calls)
	}
	for name, bad := range map[string]Request{
		"no name":                {Kind: "sftp-folder", Settings: json.RawMessage(`{}`), Environment: "test"},
		"no environment":         {Kind: "sftp-folder", Settings: json.RawMessage(`{}`), Name: "retail-sftp"},
		"settings it has not":    {Kind: "sftp-folder", Settings: json.RawMessage(`{"host":"x"}`), Name: "retail-sftp", Environment: "test"},
		"an environment of ours": {Kind: "sftp-folder", Settings: json.RawMessage(`{}`), Name: "retail-sftp", Environment: "staging"},
	} {
		if _, err := down.Run(t.Context(), bad); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%s: %v, want a bad request", name, err)
		}
	}
}

// On SFTPGo itself, with the account and the users that scripts/sftp-gateway.sh makes
// (scripts/test-sftp-intake.sh, which sets these variables; skipped without it).
func TestGatewayAccountOnSFTPGo(t *testing.T) {
	url, keyFile := os.Getenv("LIBREDI_TEST_GATEWAY_API"), os.Getenv("LIBREDI_TEST_GATEWAY_KEY")
	if url == "" {
		t.Skip("LIBREDI_TEST_GATEWAY_API is not set: scripts/test-sftp-intake.sh runs this test")
	}
	key, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	users := map[string][]string{"test/retail-sftp": {"tested"}, "test/nobody": {"no-such-user"}}
	run := func(key, name string) Result {
		t.Helper()
		tester := &Tester{Gateway: &Gateway{API: &sftpgateway.API{URL: url, Key: []byte(key), Account: "libredi-sweeper"}, Users: users}}
		res, err := tester.Run(t.Context(), Request{Kind: "sftp-folder", Settings: json.RawMessage(`{}`), Name: name, Environment: "test", Write: true})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	for range 2 { // the test file of the first is gone
		if res := run(strings.TrimSpace(string(key)), "retail-sftp"); !res.OK || len(res.Steps) != 3 || *res.Steps[1].FileCount != 0 {
			t.Fatalf("an account that is set: %+v", res)
		}
	}
	if res := run(strings.TrimSpace(string(key)), "nobody"); res.OK || res.Steps[1].Code != "GATEWAY_FOLDER_MISSING" {
		t.Errorf("a user the gateway does not have: %+v", res)
	}
	if res := run("another.key", "retail-sftp"); res.OK || res.Steps[0].Code != "GATEWAY_REFUSED" {
		t.Errorf("a key it does not have: %+v", res)
	}
}
