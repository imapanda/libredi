package email

import (
	"errors"
	"net"
	"os"
	"testing"
	"time"
)

// A library that sets its own deadlines, as imapclient does from another goroutine, does not undo
// the timeout of the endpoint: a server that says nothing is given up in time.
func TestTheEndpointsTimeoutIsTheLongestDeadline(t *testing.T) {
	for name, set := range map[string]func(net.Conn) error{
		"a later read deadline": func(c net.Conn) error { return c.SetReadDeadline(time.Now().Add(time.Hour)) },
		"no read deadline":      func(c net.Conn) error { return c.SetReadDeadline(time.Time{}) },
		"a later deadline":      func(c net.Conn) error { return c.SetDeadline(time.Now().Add(time.Hour)) },
	} {
		t.Run(name, func(t *testing.T) {
			client, server := net.Pipe()
			defer func() { _, _ = client.Close(), server.Close() }()
			c := &idleConn{Conn: client}
			c.idle.Store(int64(200 * time.Millisecond))
			read := make(chan error, 1)
			go func() {
				_, err := c.Read(make([]byte, 1))
				read <- err
			}()
			time.Sleep(50 * time.Millisecond) // in the middle of the read
			if err := set(c); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-read:
				if !errors.Is(err, os.ErrDeadlineExceeded) {
					t.Errorf("%v, want a deadline exceeded", err)
				}
			case <-time.After(5 * time.Second):
				t.Error("the read lasts past the timeout of the endpoint")
			}
		})
	}

	// An earlier one is kept.
	client, server := net.Pipe()
	defer func() { _, _ = client.Close(), server.Close() }()
	c := &idleConn{Conn: client}
	c.idle.Store(int64(time.Hour))
	go func() {
		time.Sleep(20 * time.Millisecond)
		_ = c.SetReadDeadline(time.Now())
	}()
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Errorf("%v, want a deadline exceeded", err)
	}
}
