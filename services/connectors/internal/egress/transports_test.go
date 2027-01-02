package egress_test

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"net"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// What docs/threat-model.md says of the outbound guard, for each transport (#674): with the policy
// of the service, none of them opens a connection to an address of the private network.
func TestEveryTransportGoesThroughTheGuard(t *testing.T) {
	var reached atomic.Int32
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			reached.Add(1)
			_ = conn.Close()
		}
	}()
	egress.SetDefault(egress.Policy{})
	t.Cleanup(egress.Reset)

	const host = "127.0.0.1"
	port := ln.Addr().(*net.TCPAddr).Port
	addr := ln.Addr().String()
	timeout := config.Duration(5 * time.Second)
	password := secret.Ref{Env: "TEST_PASSWORD"}
	env := func(string) string { return "not-a-real-password" }
	server := func(tls string) email.Server {
		s := email.Server{Host: host, Port: port, User: "edi", Password: password, TLS: tls, Timeout: timeout}
		if tls == email.TLSNone {
			s.Password = secret.Ref{} // a password needs TLS
		}
		return s
	}
	dial := func(c interface {
		Dialer(getenv func(string) string) (remote.Dialer, error)
	}) func(context.Context) error {
		return func(ctx context.Context) error {
			open, err := c.Dialer(env)
			if err != nil {
				return err
			}
			_, err = open(ctx)
			return err
		}
	}
	ftp := func(tls string) func(context.Context) error {
		return dial(remote.FTPConfig{Host: host, Port: port, User: "edi", Password: password, TLS: tls, Timeout: timeout})
	}
	imap := func(tls string) func(context.Context) error {
		return func(ctx context.Context) error {
			p, err := email.NewPoller("mailbox", email.IMAPConfig{Server: server(tls), AllowedSenders: []string{"@partner.test"},
				AuthServID: "mx.test"}, env)
			if err != nil {
				return err
			}
			p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
			p.Deliver = func(context.Context, email.Received) error { return nil }
			_, err = p.PollOnce(ctx)
			return err
		}
	}
	smtp := func(tls string) func(context.Context) error {
		return func(ctx context.Context) error {
			c := email.SMTPConfig{Server: server(tls), From: "edi@libredi.test"}
			if tls == email.TLSNone {
				c.User = ""
			}
			s, err := email.NewSender(c, env, &archive.Memory{})
			if err != nil {
				return err
			}
			_, err = s.Send(ctx, email.Mail{To: []string{"orders@partner.test"}, Text: "test"})
			return err
		}
	}
	probe := func(protocol string) func(context.Context) error {
		return func(ctx context.Context) error {
			_, err := certcheck.Probe(ctx, certcheck.Target{Protocol: protocol, Addr: addr, HostKeyFingerprint: "SHA256:x"}, 5*time.Second)
			return err
		}
	}
	transports := map[string]func(context.Context) error{
		"sftp": dial(remote.SFTPConfig{Host: host, Port: port, User: "edi", Password: password,
			HostKeyFingerprint: "SHA256:x", Timeout: timeout}),
		"ftp, explicit TLS": ftp(remote.FTPExplicitTLS),
		"ftp, implicit TLS": ftp(remote.FTPImplicitTLS),
		"ftp, no TLS":       ftp(remote.FTPPlaintext),
		"imap, TLS":         imap(email.TLSImplicit),
		"imap, STARTTLS":    imap(email.TLSStartTLS),
		"smtp, STARTTLS":    smtp(email.TLSStartTLS),
		"smtp, TLS":         smtp(email.TLSImplicit),
		"smtp, no TLS":      smtp(email.TLSNone),
		"webhook": func(ctx context.Context) error {
			s, err := webhook.NewSender(webhook.Config{URL: "https://" + addr + "/hook", Secret: password, Timeout: timeout}, env, nil)
			if err != nil {
				return err
			}
			_, err = s.Send(ctx, "key", "text/plain", []byte("test"))
			return err
		},
		"as2": func(ctx context.Context) error {
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+addr+"/as2", nil)
			if err != nil {
				return err
			}
			resp, err := as2.NewClient().Do(req)
			if err != nil {
				return err
			}
			return resp.Body.Close()
		},
		"check of a certificate":       probe(certcheck.ProtoTLS),
		"check of a certificate, FTP":  probe(certcheck.ProtoFTPExplicit),
		"check of a certificate, SMTP": probe(certcheck.ProtoSMTPStartTLS),
		"check of a certificate, IMAP": probe(certcheck.ProtoIMAPStartTLS),
		"check of a host key":          probe(certcheck.ProtoSSH),
	}
	for name, connect := range transports {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			if err := connect(ctx); !errors.Is(err, egress.ErrForbidden) {
				t.Errorf("got %v, want %v", err, egress.ErrForbidden)
			}
			if n := reached.Swap(0); n != 0 {
				t.Errorf("%d connections reached the server", n)
			}
		})
	}
}

// The uses of a function that connects without the guard, by file, and where each goes: never an
// address that an endpoint or a partner gives.
var unguarded = map[string]map[string]string{
	"internal/as2/relay.go": {
		"http.Client":           "with the transport below",
		"http.DefaultTransport": "copied, with a DialContext that is egress.Dial",
		"http.Transport":        "the same",
	},
	"internal/certcheck/probe.go": {"ftp.Dial": "a connection that egress.Dial opened"},
	"internal/conntest/configured.go": {
		"http.Client": "the api, at the address of the service's configuration, without following a redirect",
	},
	"internal/database/database.go": {
		"net.Dialer":            "the database, at the address of the service's configuration",
		"pgxpool.NewWithConfig": "the same",
	},
	"internal/egress/egress.go": {"net.Dialer": "the guard itself"},
	"internal/email/oauth.go": {
		"http.Client":           "with the transport below",
		"http.DefaultTransport": "copied, with a DialContext that is egress.Dial",
		"http.Transport":        "the same",
	},
	"internal/generated/api/api.gen.go": {
		"http.Client": "the api, when internal/intake gives no client",
	},
	"internal/intake/calls.go":  {"http.Client": "the client of intake.go, below"},
	"internal/intake/intake.go": {"http.Client": "the api, at the address of the service's configuration"},
	"internal/lease/postgres.go": {
		"net.Dialer":        "the database, at the address of the service's configuration",
		"pgx.ConnectConfig": "the same",
	},
	"internal/remote/ftp.go": {"ftp.Dial": "with a dial function that is egress.Dial"},
	"internal/server/server.go": {
		"http.Client":    "the service's own health check",
		"http.Transport": "the same",
	},
	"internal/service/service.go": {
		"http.Client": "the REST API of the SFTP gateway, at the address of the service's configuration",
	},
	"internal/sftpgateway/sftpgo.go": {
		"http.Client":           "the REST API of the SFTP gateway, at the address of the service's configuration",
		"http.DefaultTransport": "the same",
		"http.Transport":        "the same",
	},
	"internal/startup/startup.go": {
		"pgx.Connect": "the database, at the address of the service's configuration",
	},
	"internal/webhook/send.go": {
		"http.Client":           "with the transport below",
		"http.DefaultTransport": "copied, with a DialContext that is egress.Dial",
		"http.Transport":        "the same",
	},
}

// What #934, #967 and #982 add to the list above, or take from it: not asked for, whichever merges
// first. Once the three are on main, empty this.
var eitherWay = map[string][]string{
	"internal/conntest/configured.go": {"http.Client"},
	"internal/email/oauth.go":         {"http.Client", "http.DefaultTransport", "http.Transport"},
	"internal/service/service.go":     {"http.Client"},
	"internal/sftpgateway/sftpgo.go":  {"http.DefaultTransport", "http.Transport"},
}

// connects says whether a name of a package connects by itself, or makes what does.
func connects(path, name string) bool {
	switch path {
	case "net":
		return strings.HasPrefix(name, "Dial")
	case "net/smtp", "github.com/emersion/go-smtp":
		// SendMail and SendMailTLS connect too, to the address they are given.
		return strings.HasPrefix(name, "Dial") || strings.HasPrefix(name, "SendMail")
	case "crypto/tls", "golang.org/x/crypto/ssh", "github.com/emersion/go-imap/v2/imapclient",
		"github.com/jlaffaye/ftp":
		// ftp's DialWithDialFunc and the others are options, one of which gives it the guard.
		return strings.HasPrefix(name, "Dial") && !strings.HasPrefix(name, "DialWith") && name != "DialOption"
	case "github.com/jackc/pgx/v5":
		return strings.HasPrefix(name, "Connect")
	case "github.com/jackc/pgx/v5/pgxpool":
		return strings.HasPrefix(name, "New")
	case "net/http":
		switch name {
		case "Client", "Transport", "DefaultClient", "DefaultTransport", "Get", "Head", "Post", "PostForm":
			return true
		}
	case "syscall", "golang.org/x/sys/unix":
		return name == "Connect" || name == "Socket"
	}
	return false
}

// A transport added with a dial of its own would pass the test above, which does not know it: each
// use of a function that connects is either in the list, with its reason, or through egress.Dial. What
// is called through a value (a method, a function given) is not seen here: the test above is for it.
func TestNoConnectionIsOpenedBesideTheGuard(t *testing.T) {
	root := filepath.Join("..", "..")
	seen := map[string]map[string]bool{}
	files := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		files++
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		set := token.NewFileSet()
		file, err := parser.ParseFile(set, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		imports := map[string]string{}
		for _, spec := range file.Imports {
			from, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				return err
			}
			name := from[strings.LastIndexByte(from, '/')+1:]
			switch {
			case spec.Name != nil:
				name = spec.Name.Name
			case strings.HasPrefix(name, "v") && strings.Count(from, "/") > 1 && len(name) < 4:
				name = filepath.Base(filepath.Dir(from)) // a major version: github.com/jackc/pgx/v5
			case from == "github.com/emersion/go-smtp":
				name = "smtp"
			}
			imports[name] = from
		}
		if imports["testing"] != "" && strings.HasSuffix(file.Name.Name, "test") {
			return nil // a helper of the tests, such as leasetest: not in the service
		}
		ast.Inspect(file, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			pkg, ok := sel.X.(*ast.Ident)
			if !ok || !connects(imports[pkg.Name], sel.Sel.Name) {
				return true
			}
			use := pkg.Name + "." + sel.Sel.Name
			if seen[rel] == nil {
				seen[rel] = map[string]bool{}
			}
			seen[rel][use] = true
			if unguarded[rel][use] == "" {
				t.Errorf("%s: %s connects beside the guard: use egress.Dial, or say here where it goes",
					set.Position(n.Pos()), use)
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if files < 30 {
		t.Fatalf("%d files read: this test no longer finds the service's code", files)
	}
	for file, uses := range unguarded {
		for use := range uses {
			if !seen[file][use] && !slices.Contains(eitherWay[file], use) {
				t.Errorf("%s no longer uses %s: remove it from the list", file, use)
			}
		}
	}
}
