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
	"sync"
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
	// own is the longest a call may take by the endpoint's own timeouts, on a loaded machine.
	own = 8 * time.Second
	// whole is the time a poll or a job gives to one call. Most calls end long before, by the
	// endpoint's timeouts, and a call that needs it here has lost them.
	whole = time.Minute
	// short is that time for the calls that only it can end.
	short = 900 * time.Millisecond
)

// byItsCaller are the calls that only the time of their poll or job ends, when a server is never
// silent for as long as the timeout: 10 minutes for a mailbox, 5 for a mail sent, 15 for a webhook.
var byItsCaller = map[string]bool{"smtp": true, "smtp over implicit tls": true, "imap": true, "webhook": true}

// trouble is what a server does with a connection it accepted, until stop.
type trouble func(c net.Conn, stop <-chan struct{})

const drip = "sends a byte now and then"

var troubles = map[string]trouble{
	"says nothing": func(_ net.Conn, stop <-chan struct{}) { <-stop },
	"answers something else": func(c net.Conn, stop <-chan struct{}) {
		_, _ = io.WriteString(c, "<html>this is not the server you are looking for</html>\r\n")
		<-stop
	},
	"resets":         func(c net.Conn, _ <-chan struct{}) { _ = c.(*net.TCPConn).SetLinger(0) },
	"closes at once": func(net.Conn, <-chan struct{}) {},
	// Never idle, and never done.
	drip: func(c net.Conn, stop <-chan struct{}) {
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

// server listens until it is closed, and gives each connection the trouble. close waits for every
// goroutine of the server.
func server(t *testing.T, do trouble) (host string, port int, closeServer func()) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	var serving sync.WaitGroup
	serving.Go(func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			serving.Go(func() {
				defer func() { _ = c.Close() }()
				do(c, stop)
			})
		}
	})
	host, port = split(t, l.Addr().String())
	return host, port, func() { close(stop); _ = l.Close(); serving.Wait() }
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
	sftp := func(use func(remote.Dialer) func(context.Context) error) call {
		return perServer(func(host string, port int) (func(context.Context) error, error) {
			dial, err := remote.SFTPConfig{Host: host, Port: port, User: "libredi", Password: password, Timeout: config.Duration(idle),
				HostKeyFingerprint: "SHA256:" + strings.Repeat("A", 43)}.Dialer(env)
			return use(dial), err
		})
	}
	ftp := func(mode string, use func(remote.Dialer) func(context.Context) error) call {
		return perServer(func(host string, port int) (func(context.Context) error, error) {
			dial, err := remote.FTPConfig{Host: host, Port: port, User: "libredi", Password: password, Timeout: config.Duration(idle), TLS: mode}.Dialer(env)
			return use(dial), err
		})
	}
	mail := func(host string, port int, mode string) email.Server {
		s := email.Server{Host: host, Port: port, TLS: mode, Timeout: config.Duration(idle)}
		if mode != email.TLSNone {
			s.User, s.Password = "libredi", password
		}
		return s
	}
	smtp := func(mode string) call {
		return perServer(func(host string, port int) (func(context.Context) error, error) {
			s, err := email.NewSender(email.SMTPConfig{Server: mail(host, port, mode), From: "edi@example.org"}, env, files)
			if err != nil {
				return nil, err
			}
			s.Retry = once
			return func(ctx context.Context) error {
				_, err := s.Send(ctx, email.Mail{To: []string{"partner@example.org"}, Subject: "Order", Text: "An order."})
				return err
			}, nil
		})
	}
	return map[string]call{
		"sftp poll":              sftp(poll),
		"sftp push":              sftp(push),
		"ftp poll":               ftp(remote.FTPPlaintext, poll),
		"ftps poll (explicit)":   ftp(remote.FTPExplicitTLS, poll),
		"ftps push (implicit)":   ftp(remote.FTPImplicitTLS, push),
		"smtp":                   smtp(email.TLSNone),
		"smtp over implicit tls": smtp(email.TLSImplicit),
		"imap": perServer(func(host string, port int) (func(context.Context) error, error) {
			p, err := email.NewPoller("mailbox", email.IMAPConfig{Server: mail(host, port, email.TLSImplicit), RequireAuthentication: email.AuthNone,
				AllowedSenders: []string{"@example.org"}}, env)
			if err != nil {
				return nil, err
			}
			p.Archive, p.Leases, p.Owner = files, &lease.Memory{}, "test"
			p.Deliver = func(context.Context, email.Received) error { return errors.New("nothing to deliver") }
			return func(ctx context.Context) error { _, err := p.PollOnce(ctx); return err }, nil
		}),
		"webhook": perServer(func(host string, port int) (func(context.Context) error, error) {
			s, err := webhook.NewSender(webhook.Config{URL: "http://" + net.JoinHostPort(host, strconv.Itoa(port)) + "/orders", AllowHTTP: true,
				Secret: secret.Ref{Env: "SECRET"}, Timeout: config.Duration(idle)}, env, nil)
			if err != nil {
				return nil, err
			}
			s.Retry = once
			return func(ctx context.Context) error {
				_, err := s.Send(ctx, "delivery-1", "application/edifact", []byte("UNB'"))
				return err
			}, nil
		}),
		"the api": perServer(func(host string, port int) (func(context.Context) error, error) {
			c, err := intake.New(intake.Options{URL: "http://" + net.JoinHostPort(host, strconv.Itoa(port)), Token: "t", Environment: "test",
				HTTPClient: &http.Client{Timeout: idle, Transport: &http.Transport{DisableKeepAlives: true}}})
			if err != nil {
				return nil, err
			}
			return func(ctx context.Context) error {
				_, err := c.Record(ctx, intake.File{Ref: ref, Size: 27, IdempotencyKey: "k", EndpointID: "partner"})
				return err
			}, nil
		}),
	}
}

// perServer makes a call of a transport that is built once for each server, as the service builds
// one for each endpoint: what it keeps from a call to the next is part of the test.
func perServer(build func(host string, port int) (func(context.Context) error, error)) call {
	var mu sync.Mutex
	built := map[int]func(context.Context) error{}
	return func(ctx context.Context, host string, port int) error {
		mu.Lock()
		use := built[port]
		if use == nil {
			var err error
			if use, err = build(host, port); err != nil {
				mu.Unlock()
				return retry.Permanent(err)
			}
			built[port] = use
		}
		mu.Unlock()
		return use(ctx)
	}
}

func TestEveryTransportOutlastsAServerInTrouble(t *testing.T) {
	for name, use := range calls(t) {
		for what, do := range troubles {
			t.Run(name+" "+what, func(t *testing.T) {
				before := runtime.NumGoroutine()
				host, port, closeServer := server(t, do)
				given := whole
				if what == drip && byItsCaller[name] {
					given = short
				}
				check(t, use, host, port, given)
				closeServer()
				leftBehind(t, before)
			})
		}
		t.Run(name+" is refused", func(t *testing.T) {
			before := runtime.NumGoroutine()
			l, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			host, port := split(t, l.Addr().String())
			_ = l.Close()
			check(t, use, host, port, whole)
			leftBehind(t, before)
		})
	}
}

func check(t *testing.T, use call, host string, port int, given time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), given)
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
	case <-time.After(own):
		t.Fatalf("it is still waiting after %v", own)
	}
}

// leftBehind fails when more goroutines run than before the call, once they have had time to end.
func leftBehind(t *testing.T, before int) {
	t.Helper()
	deadline := time.Now().Add(own)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			stacks := make([]byte, 64<<10)
			t.Fatalf("%d goroutines left behind\n%s", runtime.NumGoroutine()-before, stacks[:runtime.Stack(stacks, true)])
		}
		time.Sleep(10 * time.Millisecond)
	}
}
