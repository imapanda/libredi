package remote

import (
	"io"
	"net"
	"strconv"
	"sync"
	"testing"
	"time"
)

// faultyLink sits between a client and a server, and misbehaves on demand as a network does:
// a partition holds every byte in both directions while the connections stay open (a half-open
// connection, as a firewall that drops packets makes); a rate slows every connection down.
type faultyLink struct {
	ln     net.Listener
	target string

	mu    sync.Mutex
	cond  *sync.Cond
	held  bool
	rate  int // bytes per second and direction; 0 means as fast as it goes
	conns []net.Conn
}

func startLink(t *testing.T, target string) *faultyLink {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l := &faultyLink{ln: ln, target: target}
	l.cond = sync.NewCond(&l.mu)
	t.Cleanup(l.close)
	go func() {
		for {
			client, err := ln.Accept()
			if err != nil {
				return
			}
			server, err := net.Dial("tcp", target)
			if err != nil {
				_ = client.Close()
				continue
			}
			l.mu.Lock()
			l.conns = append(l.conns, client, server)
			l.mu.Unlock()
			go l.pipe(server, client)
			go l.pipe(client, server)
		}
	}()
	return l
}

func (l *faultyLink) port() int { return l.ln.Addr().(*net.TCPAddr).Port }

// partition holds every byte, or lets them through again.
func (l *faultyLink) partition(on bool) {
	l.mu.Lock()
	l.held = on
	l.mu.Unlock()
	l.cond.Broadcast()
}

// slow limits every connection to bytesPerSecond in each direction.
func (l *faultyLink) slow(bytesPerSecond int) {
	l.mu.Lock()
	l.rate = bytesPerSecond
	l.mu.Unlock()
}

func (l *faultyLink) close() {
	_ = l.ln.Close()
	l.mu.Lock()
	for _, c := range l.conns {
		_ = c.Close()
	}
	l.held = false
	l.mu.Unlock()
	l.cond.Broadcast()
}

func (l *faultyLink) pipe(dst, src net.Conn) {
	defer func() { _ = dst.Close() }()
	buf := make([]byte, 16<<10)
	for {
		l.mu.Lock()
		rate := l.rate
		l.mu.Unlock()
		chunk := buf
		if rate > 0 {
			chunk = buf[:max(min(len(buf), rate/20), 1)] // 20 chunks a second
		}
		n, err := src.Read(chunk)
		if n > 0 {
			l.mu.Lock()
			for l.held {
				l.cond.Wait()
			}
			l.mu.Unlock()
			if _, werr := dst.Write(chunk[:n]); werr != nil {
				return
			}
			if rate > 0 {
				time.Sleep(time.Duration(n) * time.Second / time.Duration(rate))
			}
		}
		if err != nil {
			if err == io.EOF {
				if tc, ok := dst.(*net.TCPConn); ok {
					_ = tc.CloseWrite()
					return
				}
			}
			return
		}
	}
}

// through returns the address of the link for a server at host:port.
func through(t *testing.T, host string, port int) (*faultyLink, int) {
	t.Helper()
	l := startLink(t, net.JoinHostPort(host, strconv.Itoa(port)))
	return l, l.port()
}
