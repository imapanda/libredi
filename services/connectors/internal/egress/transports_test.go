package egress_test

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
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

// The files that open connections without the guard, and where those go: never an address that an
// endpoint or a partner gives.
var unguarded = map[string]string{
	"internal/egress/egress.go":         "the guard itself",
	"internal/generated/api/api.gen.go": "the client of the api, given its HTTP client by internal/intake",
	"internal/intake/intake.go":         "the api, at the address of the service's configuration",
	"internal/lease/postgres.go":        "the database, at the address of the service's configuration",
	"internal/server/server.go":         "the service's own health check",
	"internal/service/service.go":       "the REST API of the SFTP gateway, at the address of the service's configuration",
	"internal/sftpgateway/sftpgo.go":    "the same, without a client of its own",
	"internal/webhook/send.go":          "a transport whose DialContext is the guard",
}

// connects says whether a name of a package opens a connection by itself.
func connects(path, name string) bool {
	switch path {
	case "net", "crypto/tls", "golang.org/x/crypto/ssh", "net/smtp", "github.com/emersion/go-smtp",
		"github.com/emersion/go-imap/v2/imapclient":
		return strings.HasPrefix(name, "Dial")
	case "net/http":
		switch name {
		case "Client", "Transport", "DefaultClient", "DefaultTransport", "Get", "Head", "Post", "PostForm":
			return true
		}
	case "github.com/pkg/sftp":
		return name == "Dial"
	}
	return false
}

// A transport added with a dial of its own would pass the test above, which does not know it: each
// use of a function that connects is either in the list, with its reason, or through egress.Dial.
func TestNoConnectionIsOpenedBesideTheGuard(t *testing.T) {
	root := filepath.Join("..", "..")
	seen := map[string]bool{}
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
			case from == "github.com/emersion/go-smtp":
				name = "smtp"
			}
			imports[name] = from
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
			seen[rel] = true
			if unguarded[rel] == "" {
				t.Errorf("%s: %s.%s connects beside the guard: use egress.Dial, or say here where it goes",
					set.Position(n.Pos()), pkg.Name, sel.Sel.Name)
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
	for file := range unguarded {
		if !seen[file] {
			t.Errorf("%s no longer connects by itself: remove it from the list", file)
		}
	}
}
