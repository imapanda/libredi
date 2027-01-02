// Package connlimit is a listener of Caddy that limits the connections open at once: those of one
// client address, and all of them together. The limit of requests (rate_limit) sees a client once its
// headers are in; what a connection takes of the proxy's memory, it takes from its start.
//
//	servers {
//		listener_wrappers {
//			connection_limit {
//				per_address 200
//				total 2000
//			}
//			tls
//		}
//	}
package connlimit

import (
	"errors"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/caddyconfig/caddyfile"
	"go.uber.org/zap"
)

func init() {
	caddy.RegisterModule(Limit{})
}

// reportEvery is the least time between two lines of the log on refused connections: a client that
// opens thousands must not fill it.
const reportEvery = 10 * time.Second

// Limit is the module caddy.listeners.connection_limit. A connection over a limit is closed at
// once, before TLS. Those of the loopback are not counted: the health check of the container.
type Limit struct {
	// PerAddress is the most connections of one client address, an IPv6 one counted by /56 as the
	// limit of requests does. 0: no limit, for a proxy behind a front, whose address is the only one.
	PerAddress int `json:"per_address,omitempty"`
	// Total is the most connections in all, on every port of the proxy. 0: no limit.
	Total int `json:"total,omitempty"`

	open   *counters
	logger *zap.Logger
}

// process counts the connections of every listener of the process: they share its memory.
var process = newCounters()

// CaddyModule returns the module's name and how to make one.
func (Limit) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "caddy.listeners.connection_limit",
		New: func() caddy.Module { return new(Limit) },
	}
}

// UnmarshalCaddyfile reads `connection_limit { per_address <n>; total <n> }`.
func (l *Limit) UnmarshalCaddyfile(d *caddyfile.Dispenser) error {
	d.Next()
	if d.NextArg() {
		return d.ArgErr()
	}
	for d.NextBlock(0) {
		var target *int
		switch d.Val() {
		case "per_address":
			target = &l.PerAddress
		case "total":
			target = &l.Total
		default:
			return d.Errf("unknown option of connection_limit: %s", d.Val())
		}
		if !d.NextArg() {
			return d.ArgErr()
		}
		n, err := strconv.Atoi(d.Val())
		if err != nil || n < 0 {
			return d.Errf("connection_limit expects a number of connections, got %q", d.Val())
		}
		*target = n
		if d.NextArg() {
			return d.ArgErr()
		}
	}
	return nil
}

// Provision prepares the limit for use.
func (l *Limit) Provision(ctx caddy.Context) error {
	l.open = process
	l.logger = ctx.Logger()
	return nil
}

// Validate refuses limits that mean nothing.
func (l *Limit) Validate() error {
	if l.PerAddress < 0 || l.Total < 0 {
		return errors.New("connection_limit: a limit is a number of connections, 0 for none")
	}
	return nil
}

// WrapListener returns a listener that gives only the connections within the limits.
func (l *Limit) WrapListener(ln net.Listener) net.Listener {
	return &listener{Listener: ln, limit: l}
}

type listener struct {
	net.Listener
	limit *Limit
}

// Accept waits for the next connection within the limits, and closes those over them.
func (l *listener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		client, counted := clientOf(c.RemoteAddr())
		if !counted {
			return c, nil
		}
		reached := l.limit.open.take(client, l.limit.PerAddress, l.limit.Total)
		if reached == "" {
			return &conn{Conn: c, release: sync.OnceFunc(func() { l.limit.open.release(client) })}, nil
		}
		if n := l.limit.open.refused(time.Now()); n > 0 {
			l.limit.logger.Warn("too many connections",
				zap.String("limit", reached), zap.Stringer("client", client), zap.Int("refused", n))
		}
		// Without lingering: the kernel keeps nothing of a refused connection either.
		if tcp, ok := c.(interface{ SetLinger(sec int) error }); ok {
			_ = tcp.SetLinger(0)
		}
		_ = c.Close()
	}
}

// clientOf returns what a connection counts for: its address, or the /56 of an IPv6 one. The
// loopback, and what has no address, count for nothing.
func clientOf(addr net.Addr) (client netip.Prefix, counted bool) {
	tcp, ok := addr.(*net.TCPAddr)
	if !ok {
		return netip.Prefix{}, false
	}
	ip := tcp.AddrPort().Addr().Unmap().WithZone("")
	if !ip.IsValid() || ip.IsLoopback() {
		return netip.Prefix{}, false
	}
	bits := 32
	if ip.Is6() {
		bits = 56
	}
	client, err := ip.Prefix(bits)
	return client, err == nil
}

// conn gives its place back when it closes.
type conn struct {
	net.Conn
	release func()
}

func (c *conn) Close() error {
	defer c.release()
	return c.Conn.Close()
}

// CloseWrite is what the HTTP server calls so that a client reads the end of an answer, such as a
// refused upload, before the connection closes.
func (c *conn) CloseWrite() error {
	if w, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return w.CloseWrite()
	}
	return errors.ErrUnsupported
}

// counters are the connections open now.
type counters struct {
	mu       sync.Mutex
	total    int
	byClient map[netip.Prefix]int
	unsaid   int
	lastSaid time.Time
	saidOnce bool
}

func newCounters() *counters {
	return &counters{byClient: make(map[netip.Prefix]int)}
}

// take counts one more connection of the client, or returns the limit that it would pass.
func (c *counters) take(client netip.Prefix, perAddress, total int) (reached string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if perAddress > 0 && c.byClient[client] >= perAddress {
		return "per_address"
	}
	if total > 0 && c.total >= total {
		return "total"
	}
	c.byClient[client]++
	c.total++
	return ""
}

func (c *counters) release(client netip.Prefix) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.total--
	// An address without a connection takes no memory.
	if c.byClient[client]--; c.byClient[client] <= 0 {
		delete(c.byClient, client)
	}
}

// refused counts a refusal, and returns how many to report now: 0 when a line is too recent.
func (c *counters) refused(now time.Time) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.unsaid++
	if c.saidOnce && now.Sub(c.lastSaid) < reportEvery {
		return 0
	}
	n := c.unsaid
	c.unsaid, c.lastSaid, c.saidOnce = 0, now, true
	return n
}

// Interface guards
var (
	_ caddy.Provisioner     = (*Limit)(nil)
	_ caddy.Validator       = (*Limit)(nil)
	_ caddy.ListenerWrapper = (*Limit)(nil)
	_ caddyfile.Unmarshaler = (*Limit)(nil)
)
