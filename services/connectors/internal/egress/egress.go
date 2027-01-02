// Package egress guards the connections the connectors open to partners and ERPs against
// server-side request forgery: a configured address (a webhook URL, an SFTP host, a mail
// server) must not be a way into the internal network or the cloud metadata service.
//
// The check runs in net.Dialer.Control, on the address the dialer is about to connect
// to, after name resolution: a name that resolves to a public address when it is
// configured and to an internal one later (DNS rebinding) is still refused.
package egress

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// ErrForbidden is the generic refusal: it never says which address the name resolved to.
var ErrForbidden = errors.New("DESTINATION_FORBIDDEN: the destination is not allowed for outbound connections")

// Code returns the stable code of ErrForbidden, for logs and test results.
func Code(err error) string {
	if errors.Is(err, ErrForbidden) {
		return "DESTINATION_FORBIDDEN"
	}
	return ""
}

// refused lists the ranges no partner or ERP endpoint should be in, unless allowed.
var refused = mustPrefixes(
	"0.0.0.0/8",       // "this network", unspecified
	"10.0.0.0/8",      // private (RFC 1918)
	"100.64.0.0/10",   // carrier-grade NAT (RFC 6598)
	"127.0.0.0/8",     // loopback
	"169.254.0.0/16",  // link-local, with the cloud metadata service 169.254.169.254
	"172.16.0.0/12",   // private (RFC 1918)
	"192.0.0.0/24",    // IETF protocol assignments
	"192.0.2.0/24",    // documentation
	"192.168.0.0/16",  // private (RFC 1918)
	"198.18.0.0/15",   // benchmarking
	"198.51.100.0/24", // documentation
	"203.0.113.0/24",  // documentation
	"224.0.0.0/4",     // multicast
	"240.0.0.0/4",     // reserved, and 255.255.255.255
	"::/128",          // unspecified
	"::1/128",         // loopback
	"64:ff9b:1::/48",  // local-use NAT64
	"100::/64",        // discard
	"2001:db8::/32",   // documentation
	"fc00::/7",        // unique local (ULA), with the metadata address fd00:ec2::254
	"fe80::/10",       // link-local
	"ff00::/8",        // multicast
)

var nat64 = netip.MustParsePrefix("64:ff9b::/96")

func mustPrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(cidrs))
	for i, c := range cidrs {
		out[i] = netip.MustParsePrefix(c)
	}
	return out
}

// Policy decides which destinations outbound connections may reach. The zero value
// refuses every range above; Allow and AllowHosts open exceptions, for an ERP or a
// partner reached over a private network.
type Policy struct {
	Allow      []netip.Prefix // networks allowed even if they are internal
	AllowHosts []string       // host names allowed whatever they resolve to, compared case-insensitively
	// Resolver resolves names when dialing; nil means the system resolver.
	Resolver *net.Resolver
	// RefuseAll refuses every destination, whatever Allow and AllowHosts say, before its name is
	// resolved: the shadow mode, in which nothing may reach anyone.
	RefuseAll bool
}

// ParseAllow reads an allow-list of CIDRs, addresses and host names.
func ParseAllow(entries []string) (Policy, error) {
	var p Policy
	for _, e := range entries {
		e = strings.TrimSpace(e)
		switch {
		case e == "":
		case strings.Contains(e, "/"):
			prefix, err := netip.ParsePrefix(e)
			if err != nil {
				return Policy{}, fmt.Errorf("egress allow %q: %w", e, err)
			}
			p.Allow = append(p.Allow, prefix.Masked())
		default:
			if addr, err := netip.ParseAddr(e); err == nil {
				// An address of one interface (fe80::1%eth0) would open it on every interface:
				// the guard checks addresses without their zone.
				if addr.Zone() != "" {
					return Policy{}, fmt.Errorf("egress allow %q: an address of the allow-list has no zone", e)
				}
				p.Allow = append(p.Allow, netip.PrefixFrom(addr, addr.BitLen()))
			} else {
				p.AllowHosts = append(p.AllowHosts, strings.ToLower(strings.TrimSuffix(e, ".")))
			}
		}
	}
	return p, nil
}

// Allowed reports whether ip may be connected to.
func (p Policy) Allowed(ip netip.Addr) bool {
	if p.RefuseAll {
		return false
	}
	// A zone (fe80::1%eth0) names an interface: the address is the same, and a prefix never
	// contains an address that has one, so it is checked without it.
	ip = ip.WithZone("")
	ip = ip.Unmap()         // ::ffff:127.0.0.1 is 127.0.0.1
	if nat64.Contains(ip) { // 64:ff9b::a.b.c.d reaches a.b.c.d through a NAT64 gateway
		b := ip.As16()
		ip = netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
	}
	for _, a := range p.Allow {
		if a.Contains(ip) {
			return true
		}
	}
	for _, r := range refused {
		if r.Contains(ip) {
			return false
		}
	}
	return ip.IsValid()
}

func (p Policy) hostAllowed(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	for _, h := range p.AllowHosts {
		if h == host {
			return true
		}
	}
	return false
}

// control is the net.Dialer hook: it runs for every address the dialer tries, after
// resolution, before the connection is made.
func (p Policy) control(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil || !p.Allowed(ap.Addr()) {
		return ErrForbidden
	}
	return nil
}

// DialContext connects like net.Dialer.DialContext with timeout and keepalives, refusing
// destinations the policy forbids. A host name on AllowHosts is not checked.
func (p Policy) DialContext(ctx context.Context, network, address string, timeout time.Duration) (net.Conn, error) {
	if p.RefuseAll {
		return nil, retry.Permanent(ErrForbidden)
	}
	d := &net.Dialer{Timeout: timeout, KeepAlive: 15 * time.Second, Resolver: p.Resolver}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	if !p.hostAllowed(host) {
		d.Control = p.control
	}
	conn, err := d.DialContext(ctx, network, address)
	if errors.Is(err, ErrForbidden) {
		// The error of the dialer names the resolved address: drop it. A retry would meet
		// the same refusal, so the transports give up at once.
		return nil, retry.Permanent(ErrForbidden)
	}
	return conn, err
}

// DialPeer connects to another port of a host a connection of this process reached already: the
// data connection of an FTP session, whose server the policy accepted by its name or its address
// (#676). peer is the remote address of that connection, and no other address is reachable so.
func DialPeer(ctx context.Context, peer net.Addr, port string, timeout time.Duration) (net.Conn, error) {
	host, _, err := net.SplitHostPort(peer.String())
	if err != nil {
		return nil, err
	}
	return (&net.Dialer{Timeout: timeout, KeepAlive: 15 * time.Second}).DialContext(ctx, peer.Network(), net.JoinHostPort(host, port))
}

// The policy of the process. It allows everything until SetDefault, so that libraries and
// their tests reach local servers; cmd/connectors sets the restrictive policy at start.
var (
	mu      sync.RWMutex
	current *Policy
)

// SetDefault installs the policy every guarded dialer of the process uses.
func SetDefault(p Policy) {
	mu.Lock()
	defer mu.Unlock()
	current = &p
}

// Reset removes the policy of the process, for tests that install one.
func Reset() {
	mu.Lock()
	defer mu.Unlock()
	current = nil
}

// Dial connects through the policy of the process, or directly when none is set.
func Dial(ctx context.Context, network, address string, timeout time.Duration) (net.Conn, error) {
	mu.RLock()
	p := current
	mu.RUnlock()
	if p == nil {
		return (&net.Dialer{Timeout: timeout, KeepAlive: 15 * time.Second}).DialContext(ctx, network, address)
	}
	return p.DialContext(ctx, network, address, timeout)
}
