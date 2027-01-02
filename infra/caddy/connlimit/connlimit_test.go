package connlimit

import (
	"errors"
	"io"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2/caddyconfig/caddyfile"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
)

// fakeListener gives the connections of a test, each from the address it names.
type fakeListener struct{ conns chan net.Conn }

func (l *fakeListener) Accept() (net.Conn, error) {
	c, ok := <-l.conns
	if !ok {
		return nil, net.ErrClosed
	}
	return c, nil
}
func (l *fakeListener) Close() error   { return nil }
func (l *fakeListener) Addr() net.Addr { return &net.TCPAddr{} }

type fakeConn struct {
	net.Conn
	from   net.Addr
	closed int
	half   int
	linger int
}

func (c *fakeConn) RemoteAddr() net.Addr        { return c.from }
func (c *fakeConn) Close() error                { c.closed++; return nil }
func (c *fakeConn) CloseWrite() error           { c.half++; return nil }
func (c *fakeConn) SetLinger(seconds int) error { c.linger = seconds; return nil }

func from(ip string) *fakeConn {
	return &fakeConn{from: &net.TCPAddr{IP: net.ParseIP(ip), Port: 40000}, linger: -1}
}

// limited is a listener with these limits, and the log that it writes.
func limited(perAddress, total int) (*fakeListener, net.Listener, *observer.ObservedLogs) {
	core, logs := observer.New(zap.InfoLevel)
	limit := &Limit{PerAddress: perAddress, Total: total, open: newCounters(), logger: zap.New(core)}
	source := &fakeListener{conns: make(chan net.Conn, 100)}
	return source, limit.WrapListener(source), logs
}

// accepted sends the connections, then returns those that the listener gave.
func accepted(t *testing.T, source *fakeListener, ln net.Listener, conns ...*fakeConn) []net.Conn {
	t.Helper()
	// The last one is of the loopback, which is never refused: it says that the others are done.
	last := from("127.0.0.1")
	for _, c := range append(conns, last) {
		source.conns <- c
	}
	var given []net.Conn
	for {
		c, err := ln.Accept()
		if err != nil {
			t.Fatal(err)
		}
		if c == net.Conn(last) {
			return given
		}
		given = append(given, c)
	}
}

func TestLimitsTheConnectionsOfOneAddress(t *testing.T) {
	source, ln, _ := limited(2, 0)
	third := from("203.0.113.7")
	given := accepted(t, source, ln, from("203.0.113.7"), from("203.0.113.7"), third, from("203.0.113.8"))
	if len(given) != 3 {
		t.Fatalf("%d connections given, want 2 of the first address and 1 of the other", len(given))
	}
	if third.closed != 1 || third.linger != 0 {
		t.Errorf("the connection over the limit: closed %d times, linger %d", third.closed, third.linger)
	}
	// One that closes makes room for one, and once only.
	_ = given[0].Close()
	_ = given[0].Close()
	again := accepted(t, source, ln, from("203.0.113.7"), from("203.0.113.7"))
	if len(again) != 1 {
		t.Errorf("%d connections given after one closed twice, want 1", len(again))
	}
}

func TestCountsAnIPv6ClientByItsNetwork(t *testing.T) {
	source, ln, _ := limited(1, 0)
	given := accepted(t, source, ln,
		from("2001:db8:1:200::1"), from("2001:db8:1:2ff::2"), from("2001:db8:1:300::1"),
		// The same address, written as IPv4 and as IPv6.
		from("198.51.100.1"), from("::ffff:198.51.100.1"))
	if len(given) != 3 {
		t.Errorf("%d connections given, want one of each /56 and one of the IPv4 address", len(given))
	}
}

func TestLimitsTheConnectionsInAll(t *testing.T) {
	source, ln, _ := limited(0, 3)
	given := accepted(t, source, ln,
		from("203.0.113.1"), from("203.0.113.1"), from("203.0.113.2"), from("203.0.113.3"))
	if len(given) != 3 {
		t.Errorf("%d connections given, want 3", len(given))
	}
}

func TestListenersOfOneProcessShareTheTotal(t *testing.T) {
	open := newCounters()
	var given int
	for range 2 {
		limit := &Limit{Total: 3, open: open, logger: zap.NewNop()}
		source := &fakeListener{conns: make(chan net.Conn, 10)}
		given += len(accepted(t, source, limit.WrapListener(source), from("203.0.113.1"), from("203.0.113.2")))
	}
	if given != 3 {
		t.Errorf("%d connections given on two ports, want 3 in all", given)
	}
}

func TestForgetsAnAddressWithoutConnections(t *testing.T) {
	open := newCounters()
	limit := &Limit{PerAddress: 5, Total: 5, open: open, logger: zap.NewNop()}
	source := &fakeListener{conns: make(chan net.Conn, 10)}
	for _, c := range accepted(t, source, limit.WrapListener(source), from("203.0.113.1"), from("2001:db8::1")) {
		_ = c.Close()
	}
	if len(open.byClient) != 0 || open.total != 0 {
		t.Errorf("kept %v, %d in all, once every connection closed", open.byClient, open.total)
	}
}

func TestSaysTheRefusalsInOneLineAtATime(t *testing.T) {
	source, ln, logs := limited(1, 0)
	accepted(t, source, ln, from("203.0.113.7"), from("203.0.113.7"), from("203.0.113.7"), from("203.0.113.7"))
	lines := logs.All()
	if len(lines) != 1 {
		t.Fatalf("%d lines for 3 refusals at once, want 1", len(lines))
	}
	fields := lines[0].ContextMap()
	if fields["limit"] != "per_address" || fields["client"] != "203.0.113.7/32" {
		t.Errorf("the line says %v", fields)
	}

	c := newCounters()
	start := time.Unix(1_800_000_000, 0)
	got := []int{c.refused(start), c.refused(start.Add(time.Second)), c.refused(start.Add(reportEvery))}
	if got[0] != 1 || got[1] != 0 || got[2] != 2 {
		t.Errorf("reported %v, want the first, nothing within 10 s, then the 2 since", got)
	}
}

func TestPassesOnTheEndOfAnAnswer(t *testing.T) {
	source, ln, _ := limited(1, 1)
	c := from("203.0.113.7")
	given := accepted(t, source, ln, c)
	if err := given[0].(interface{ CloseWrite() error }).CloseWrite(); err != nil || c.half != 1 {
		t.Errorf("CloseWrite: %v, %d times", err, c.half)
	}
	plain, _ := net.Pipe()
	if err := (&conn{Conn: plain}).CloseWrite(); !errors.Is(err, errors.ErrUnsupported) {
		t.Errorf("CloseWrite of a connection without one: %v", err)
	}
}

// On a real socket, with many clients at once: no place is lost, and the loopback has no limit.
func TestOnARealListener(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	open := newCounters()
	limit := &Limit{PerAddress: 1, Total: 1, open: open, logger: zap.NewNop()}
	ln := limit.WrapListener(inner)
	defer func() { _ = ln.Close() }()
	for range 3 {
		client, err := net.Dial("tcp", inner.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = client.Close() }()
		if _, err := ln.Accept(); err != nil {
			t.Fatal(err)
		}
	}
	if open.total != 0 {
		t.Errorf("%d connections of the loopback counted", open.total)
	}
}

func TestLosesNoPlaceWithManyAtOnce(t *testing.T) {
	open := newCounters()
	limit := &Limit{PerAddress: 50, Total: 120, open: open, logger: zap.NewNop()}
	source := &fakeListener{conns: make(chan net.Conn, 1000)}
	ln := limit.WrapListener(source)
	for i := range 1000 {
		source.conns <- from(net.IPv4(203, 0, 113, byte(i%4)).String())
	}
	close(source.conns)
	var closing sync.WaitGroup
	for {
		c, err := ln.Accept()
		if err != nil {
			break
		}
		closing.Go(func() { _ = c.Close(); _ = c.Close() })
	}
	closing.Wait()
	if open.total != 0 || len(open.byClient) != 0 {
		t.Errorf("%d places taken once every connection closed, %v", open.total, open.byClient)
	}
}

func TestStopsWithItsListener(t *testing.T) {
	source, ln, _ := limited(1, 1)
	close(source.conns)
	if _, err := ln.Accept(); !errors.Is(err, net.ErrClosed) {
		t.Errorf("Accept: %v", err)
	}
}

func TestReadsTheCaddyfile(t *testing.T) {
	var limit Limit
	good := "connection_limit {\n per_address 200\n total 2000\n}"
	if err := limit.UnmarshalCaddyfile(caddyfile.NewTestDispenser(good)); err != nil {
		t.Fatal(err)
	}
	if limit.PerAddress != 200 || limit.Total != 2000 {
		t.Errorf("read %+v", limit)
	}
	for _, bad := range []string{
		"connection_limit 5",
		"connection_limit {\n total\n}",
		"connection_limit {\n total many\n}",
		"connection_limit {\n total -1\n}",
		"connection_limit {\n total 1 2\n}",
		"connection_limit {\n per_client 1\n}",
	} {
		if err := new(Limit).UnmarshalCaddyfile(caddyfile.NewTestDispenser(bad)); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if err := (&Limit{Total: -1}).Validate(); err == nil {
		t.Error("a limit below 0 is accepted")
	}
}

var _ io.Closer = (*conn)(nil)
