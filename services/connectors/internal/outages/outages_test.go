// Package outages checks what every transport of the connectors does with a server that is in
// trouble (docs/failure-modes.md): one that refuses, accepts and says nothing, answers something
// else, resets, or sends a byte now and then for ever. Each call must end, in the time it was given,
// with an error that lets the file be tried again, and leave nothing behind.
package outages

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

const (
	// idle is the timeout of the endpoints: of a connection, and of each read and write after it.
	idle = 150 * time.Millisecond
	// whole is the time the caller gives to one call, as a poll or a job does.
	whole = 900 * time.Millisecond
	// late is how long after that a call may end on a loaded machine.
	late = 5 * time.Second
)

// trouble is what a server does with a connection it accepted, until stop.
type trouble func(c net.Conn, stop <-chan struct{})

var troubles = map[string]trouble{
	"says nothing": func(_ net.Conn, stop <-chan struct{}) { <-stop },
	"answers something else": func(c net.Conn, stop <-chan struct{}) {
		_, _ = io.WriteString(c, "<html>this is not the server you are looking for</html>\r\n")
		<-stop
	},
	"resets":         func(c net.Conn, _ <-chan struct{}) { _ = c.(*net.TCPConn).SetLinger(0) },
	"closes at once": func(net.Conn, <-chan struct{}) {},
	// Never idle, and never done: only the time given to the whole call ends it.
	"sends a byte now and then": func(c net.Conn, stop <-chan struct{}) {
		for {
			select {
			case <-stop:
				return
			case <-time.After(idle / 5):
				if _, err := c.Write([]byte("2")); err != nil {
					return
				}
			}
		}
	},
}

// server listens until the test ends, and gives each connection the trouble.
func server(t *testing.T, do trouble) (host string, port int) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	stop, ended := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				do(c, stop)
			}()
		}
	}()
	t.Cleanup(func() { close(stop); _ = l.Close(); <-ended })
	return split(t, l.Addr().String())
}

func split(t *testing.T, addr string) (string, int) {
	t.Helper()
	host, text, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(text)
	if err != nil {
		t.Fatal(err)
	}
	return host, port
}

func env(string) string { return "not-a-password" }

// call is one use of a transport against the server at host and port.
type call func(ctx context.Context, host string, port int) error

func calls(t *testing.T) map[string]call {
	t.Helper()
	files := &archive.Filesystem{Root: t.TempDir()}
	ref, _, err := files.Put(t.Context(), strings.NewReader("UNB+UNOA:3+SENDER+RECEIVER'"))
	if err != nil {
		t.Fatal(err)
	}
	once := retry.Policy{MaxAttempts: 1, Initial: time.Millisecond, Max: time.Millisecond}
	password := secret.Ref{Env: "PASSWORD"}
	poll := func(dial remote.Dialer) func(context.Context) error {
		p := &remote.Poller{Endpoint: "partner", Dial: dial, Dir: "/out", Archive: files, Leases: &lease.Memory{}, Owner: "test",
			Deliver: func(context.Context, remote.Received) error { return errors.New("nothing to deliver") }}
		return func(ctx context.Context) error { _, err := p.PollOnce(ctx); return err }
	}
	push := func(dial remote.Dialer) func(context.Context) error {
		p := &remote.Pusher{Dial: dial, Dir: "/in", Archive: files, Retry: once}
		return func(ctx context.Context) error { _, err := p.Push(ctx, "orders.edi", ref); return err }
	}
	sftp := func(host string, port int) (remote.Dialer, error) {
		return remote.SFTPConfig{Host: host, Port: port, User: "libredi", Password: password, Timeout: config.Duration(idle),
			HostKeyFingerprint: "SHA256:" + strings.Repeat("A", 43)}.Dialer(env)
	}
	ftp := func(mode string) func(host string, port int) (remote.Dialer, error) {
		return func(host string, port int) (remote.Dialer, error) {
			return remote.FTPConfig{Host: host, Port: port, User: "libredi", Password: password, Timeout: config.Duration(idle), TLS: mode}.Dialer(env)
		}
	}
	with := func(dialer func(string, int) (remote.Dialer, error), use func(remote.Dialer) func(context.Context) error) call {
		return func(ctx context.Context, host string, port int) error {
			dial, err := dialer(host, port)
			if err != nil {
				return retry.Permanent(err)
			}
			return use(dial)(ctx)
		}
	}
	mail := func(host string, port int, mode string) email.Server {
		s := email.Server{Host: host, Port: port, TLS: mode, Timeout: config.Duration(idle)}
		if mode != email.TLSNone {
			s.User, s.Password = "libredi", password
		}
		return s
	}
	smtp := func(mode string) call {
		return func(ctx context.Context, host string, port int) error {
			s, err := email.NewSender(email.SMTPConfig{Server: mail(host, port, mode), From: "edi@example.org"}, env, files)
			if err != nil {
				return retry.Permanent(err)
			}
			s.Retry = once
			_, err = s.Send(ctx, email.Mail{To: []string{"partner@example.org"}, Subject: "Order", Text: "An order."})
			return err
		}
	}
	return map[string]call{
		"sftp poll":              with(sftp, poll),
		"sftp push":              with(sftp, push),
		"ftp poll":               with(ftp(remote.FTPPlaintext), poll),
		"ftps poll (explicit)":   with(ftp(remote.FTPExplicitTLS), poll),
		"ftps push (implicit)":   with(ftp(remote.FTPImplicitTLS), push),
		"smtp":                   smtp(email.TLSNone),
		"smtp over implicit tls": smtp(email.TLSImplicit),
		"imap": func(ctx context.Context, host string, port int) error {
			p, err := email.NewPoller("mailbox", email.IMAPConfig{Server: mail(host, port, email.TLSImplicit), RequireAuthentication: email.AuthNone,
				AllowedSenders: []string{"@example.org"}}, env)
			if err != nil {
				return retry.Permanent(err)
			}
			p.Archive, p.Leases, p.Owner = files, &lease.Memory{}, "test"
			p.Deliver = func(context.Context, email.Received) error { return errors.New("nothing to deliver") }
			_, err = p.PollOnce(ctx)
			return err
		},
		"webhook": func(ctx context.Context, host string, port int) error {
			s, err := webhook.NewSender(webhook.Config{URL: "http://" + net.JoinHostPort(host, strconv.Itoa(port)) + "/orders", AllowHTTP: true,
				Secret: secret.Ref{Env: "SECRET"}, Timeout: config.Duration(whole)}, env, nil)
			if err != nil {
				return retry.Permanent(err)
			}
			s.Retry = once
			_, err = s.Send(ctx, "delivery-1", "application/edifact", []byte("UNB'"))
			return err
		},
		"the api": func(ctx context.Context, host string, port int) error {
			c, err := intake.New(intake.Options{URL: "http://" + net.JoinHostPort(host, strconv.Itoa(port)), Token: "t", Environment: "test",
				HTTPClient: &http.Client{Timeout: whole, Transport: &http.Transport{DisableKeepAlives: true}}})
			if err != nil {
				return retry.Permanent(err)
			}
			_, err = c.Record(ctx, intake.File{Ref: ref, Size: 27, IdempotencyKey: "k", EndpointID: "partner"})
			return err
		},
	}
}

// settled waits for the goroutines of a call to end, and returns how many are left over.
func settled(before int) int {
	for deadline := time.Now().Add(late); ; time.Sleep(10 * time.Millisecond) {
		if left := runtime.NumGoroutine() - before; left <= 0 || time.Now().After(deadline) {
			return left
		}
	}
}

func TestEveryTransportOutlastsAServerInTrouble(t *testing.T) {
	for name, use := range calls(t) {
		for what, do := range troubles {
			t.Run(name+" "+what, func(t *testing.T) {
				host, port := server(t, do)
				check(t, use, host, port)
			})
		}
		t.Run(name+" is refused", func(t *testing.T) {
			l, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			host, port := split(t, l.Addr().String())
			_ = l.Close()
			check(t, use, host, port)
		})
	}
}

func check(t *testing.T, use call, host string, port int) {
	t.Helper()
	before := runtime.NumGoroutine()
	ctx, cancel := context.WithTimeout(t.Context(), whole)
	defer cancel()
	failed := make(chan error, 1)
	go func() { failed <- use(ctx, host, port) }()
	select {
	case err := <-failed:
		if err == nil {
			t.Fatal("it did not fail")
		}
		if retry.IsPermanent(err) {
			t.Errorf("a server in trouble is given up for good: %v", err)
		}
	case <-time.After(whole + late):
		t.Fatal("it is still waiting, past the time it was given")
	}
	// The server's own goroutine for the connection may still be there: one at most.
	if left := settled(before + 1); left > 0 {
		stacks := make([]byte, 64<<10)
		t.Errorf("%d goroutines left behind\n%s", left, stacks[:runtime.Stack(stacks, true)])
	}
}
