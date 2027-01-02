package egress

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

func TestTheDefaultPolicyRefusesEveryInternalRange(t *testing.T) {
	var p Policy
	refusedAddrs := []string{
		"0.0.0.0", "0.1.2.3", // this network
		"10.0.0.1", "10.255.255.254", // RFC 1918
		"100.64.0.1", "100.127.255.254", // carrier-grade NAT
		"127.0.0.1", "127.8.9.10", // loopback
		"169.254.169.254", "169.254.0.1", // link-local, cloud metadata
		"172.16.0.1", "172.31.255.254", // RFC 1918
		"192.0.0.1",                                // IETF
		"192.0.2.1", "198.51.100.1", "203.0.113.1", // documentation
		"192.168.0.1", "192.168.255.254", // RFC 1918
		"198.18.0.1", "198.19.255.254", // benchmarking
		"224.0.0.1", "239.255.255.250", // multicast
		"240.0.0.1", "255.255.255.255", // reserved, broadcast
		"::", "::1", // unspecified, loopback
		"::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", // IPv4-mapped
		"64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", // NAT64 of loopback and metadata
		"64:ff9b:1::1",             // local-use NAT64
		"100::1",                   // discard
		"2001:db8::1",              // documentation
		"fc00::1", "fd00:ec2::254", // ULA, AWS metadata over IPv6
		"fe80::1", "fe80::a:b:c:d", // link-local
		"ff02::1", // multicast
	}
	for _, s := range refusedAddrs {
		if p.Allowed(netip.MustParseAddr(s)) {
			t.Errorf("%s is allowed, want refused", s)
		}
	}
	for _, s := range []string{
		"1.1.1.1", "8.8.8.8", "93.184.215.14", "172.32.0.1", "100.128.0.1", "11.0.0.1",
		"2606:4700:4700::1111", "2a00:1450:4007::1", "64:ff9b::808:808", "::ffff:8.8.8.8",
	} {
		if !p.Allowed(netip.MustParseAddr(s)) {
			t.Errorf("%s is refused, want allowed", s)
		}
	}
	if p.Allowed(netip.Addr{}) {
		t.Error("the invalid address is allowed")
	}
}

// An IPv6 address with a zone (fe80::1%eth0) is the same address for the guard: the zone
// names an interface, it does not move the address out of a refused range.
func TestAnAddressWithAZoneIsCheckedWithoutIt(t *testing.T) {
	var p Policy
	for _, a := range []string{"fe80::1%eth0", "fe80::a:b:c:d%1", "::1%lo", "fd00::1%eth1", "::ffff:127.0.0.1%x"} {
		if p.Allowed(netip.MustParseAddr(a)) {
			t.Errorf("%s allowed", a)
		}
	}
	if !p.Allowed(netip.MustParseAddr("2001:4860:4860::8888%eth0")) {
		t.Error("a public address with a zone refused")
	}
	if err := p.control("tcp6", "[fe80::1%eth0]:22", nil); err == nil {
		t.Error("a link-local address with a zone passed the check at connect")
	}
	// An allowed range matches the address without its zone too.
	allow, err := ParseAllow([]string{"fd00::/8"})
	if err != nil {
		t.Fatal(err)
	}
	if !allow.Allowed(netip.MustParseAddr("fd00::1%eth0")) {
		t.Error("an allowed address with a zone refused")
	}
	// An entry of the allow-list with a zone would open the address on every interface.
	for _, e := range []string{"fe80::1%eth0", "fe80::1%eth0/64"} {
		if _, err := ParseAllow([]string{e}); err == nil {
			t.Errorf("the entry %s accepted", e)
		}
	}
}

func TestTheAllowListOpensExceptions(t *testing.T) {
	p, err := ParseAllow([]string{"10.20.0.0/16", " 192.168.1.10 ", "fd12:3456::/32", "ERP.Internal.", ""})
	if err != nil {
		t.Fatal(err)
	}
	for s, want := range map[string]bool{
		"10.20.1.2": true, "10.21.0.1": false,
		"192.168.1.10": true, "192.168.1.11": false,
		"fd12:3456::1": true, "fd12:3457::1": false,
		"169.254.169.254": false, "127.0.0.1": false,
	} {
		if got := p.Allowed(netip.MustParseAddr(s)); got != want {
			t.Errorf("Allowed(%s) = %v, want %v", s, got, want)
		}
	}
	if !p.hostAllowed("erp.internal") || !p.hostAllowed("erp.internal.") || p.hostAllowed("erp.internal.example") {
		t.Error("the host name of the allow-list is not matched exactly and case-insensitively")
	}
	if _, err := ParseAllow([]string{"10.0.0.0/33"}); err == nil {
		t.Error("an invalid CIDR is accepted")
	}
}

// fakeDNS is a resolver whose every A query answers addr and every other query nothing,
// served in process over net.Pipe (TCP framing): no real DNS is involved.
func fakeDNS(addr netip.Addr, queries *atomic.Int32) *net.Resolver {
	return &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go serveDNS(server, addr, queries)
		return client, nil
	}}
}

func serveDNS(conn net.Conn, addr netip.Addr, queries *atomic.Int32) {
	defer conn.Close()
	for {
		var size [2]byte
		if _, err := io.ReadFull(conn, size[:]); err != nil {
			return
		}
		q := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(conn, q); err != nil || len(q) < 12 {
			return
		}
		end := 12 // the question: labels, then type and class
		for end < len(q) && q[end] != 0 {
			end += int(q[end]) + 1
		}
		end += 5
		if end > len(q) {
			return
		}
		qtype := binary.BigEndian.Uint16(q[end-4:])
		answer := qtype == 1 && addr.Is4()
		if answer && queries != nil {
			queries.Add(1)
		}
		resp := append([]byte{}, q[:2]...)
		resp = append(resp, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0) // response, recursion, 1 question
		if answer {
			resp[7] = 1
		}
		resp = append(resp, q[12:end]...)
		if answer {
			ip := addr.As4()
			resp = append(resp, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4) // name pointer, A, IN, TTL 0
			resp = append(resp, ip[:]...)
		}
		binary.BigEndian.PutUint16(size[:], uint16(len(resp)))
		if _, err := conn.Write(append(size[:], resp...)); err != nil {
			return
		}
	}
}

// localListener counts the connections made to a loopback port.
func localListener(t *testing.T) (port string, accepted func() int) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	count := make(chan int, 1)
	count <- 0
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			n := <-count
			count <- n + 1
			_ = c.Close()
		}
	}()
	_, port, _ = net.SplitHostPort(l.Addr().String())
	return port, func() int {
		time.Sleep(50 * time.Millisecond) // let a connection that was made be accepted
		n := <-count
		count <- n
		return n
	}
}

func TestANameThatResolvesToLoopbackIsRefusedAtConnect(t *testing.T) {
	// DNS rebinding: the configured name looked public; at delivery time it resolves to
	// the loopback address. The check is on the address connected to, so it is refused
	// and no connection is made.
	port, accepted := localListener(t)
	var queries atomic.Int32
	p := Policy{Resolver: fakeDNS(netip.MustParseAddr("127.0.0.1"), &queries)}
	conn, err := p.DialContext(t.Context(), "tcp", net.JoinHostPort("partner.example", port), 2*time.Second)
	if err == nil {
		_ = conn.Close()
		t.Fatal("the connection to a name resolving to 127.0.0.1 was made")
	}
	if !errors.Is(err, ErrForbidden) || Code(err) != "DESTINATION_FORBIDDEN" || !retry.IsPermanent(err) {
		t.Fatalf("error = %v, want a permanent DESTINATION_FORBIDDEN", err)
	}
	if strings.Contains(err.Error(), "127.0.0.1") || strings.Contains(err.Error(), port) {
		t.Errorf("the error %q tells the resolved address", err)
	}
	if queries.Load() == 0 {
		t.Error("the fake resolver was not asked: the name was not resolved by the dialer")
	}
	if n := accepted(); n != 0 {
		t.Errorf("%d connections reached the loopback listener", n)
	}
}

func TestAddressesAreCheckedWithoutResolution(t *testing.T) {
	port, accepted := localListener(t)
	for _, host := range []string{"127.0.0.1", "::ffff:127.0.0.1", "localhost"} {
		_, err := Policy{}.DialContext(t.Context(), "tcp", net.JoinHostPort(host, port), 2*time.Second)
		if !errors.Is(err, ErrForbidden) {
			t.Errorf("%s: error = %v, want DESTINATION_FORBIDDEN", host, err)
		}
	}
	if n := accepted(); n != 0 {
		t.Errorf("%d connections reached the loopback listener", n)
	}
}

func TestAllowedDestinationsConnect(t *testing.T) {
	port, accepted := localListener(t)
	loopback := netip.MustParseAddr("127.0.0.1")
	for name, p := range map[string]Policy{
		"cidr": {Allow: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}, Resolver: fakeDNS(loopback, nil)},
		"host": {AllowHosts: []string{"erp.internal"}, Resolver: fakeDNS(loopback, nil)},
	} {
		host := "partner.example"
		if name == "host" {
			host = "ERP.internal"
		}
		conn, err := p.DialContext(t.Context(), "tcp", net.JoinHostPort(host, port), 2*time.Second)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		_ = conn.Close()
	}
	if n := accepted(); n != 2 {
		t.Errorf("%d connections, want 2", n)
	}
}

func TestDialUsesTheDefaultPolicyOnceSet(t *testing.T) {
	port, _ := localListener(t)
	addr := net.JoinHostPort("127.0.0.1", port)
	conn, err := Dial(t.Context(), "tcp", addr, time.Second)
	if err != nil {
		t.Fatalf("without a policy: %v", err)
	}
	_ = conn.Close()
	SetDefault(Policy{})
	t.Cleanup(Reset)
	if _, err := Dial(t.Context(), "tcp", addr, time.Second); Code(err) != "DESTINATION_FORBIDDEN" {
		t.Fatalf("with the default policy: %v", err)
	}
}

// The shadow mode: nothing is reached, not even what the configuration allows, and no name is
// resolved.
func TestRefuseAllRefusesWhatIsAllowed(t *testing.T) {
	p, err := ParseAllow([]string{"0.0.0.0/0", "::/0", "localhost", "erp.internal"})
	if err != nil {
		t.Fatal(err)
	}
	p.RefuseAll = true
	p.Resolver = &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) {
		t.Error("a name is resolved")
		return nil, errors.New("no resolver here")
	}}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	for _, host := range []string{"127.0.0.1", "localhost", "erp.internal", "192.0.2.1"} {
		if _, err := p.DialContext(t.Context(), "tcp", net.JoinHostPort(host, port), time.Second); !errors.Is(err, ErrForbidden) || !retry.IsPermanent(err) {
			t.Errorf("%s: %v", host, err)
		}
	}
	if p.Allowed(netip.MustParseAddr("198.51.100.7")) {
		t.Error("an address is allowed")
	}
}
