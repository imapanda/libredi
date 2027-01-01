package service

import "testing"

// The pools of the connectors have a size of their own, not pgx's default of the host's CPUs: each
// connection counts against PostgreSQL's max_connections (#557).
func TestPoolsAreSizedForTheirWork(t *testing.T) {
	for _, c := range []struct {
		concurrency int
		want        int32
	}{{0, 6}, {1, 3}, {4, 6}, {16, 18}, {1000, 66}} {
		if got := deliverConnections(c.concurrency); got != c.want {
			t.Errorf("deliverConnections(%d) = %d, want %d", c.concurrency, got, c.want)
		}
	}
}
