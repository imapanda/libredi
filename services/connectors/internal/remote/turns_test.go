package remote

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// connections counts the connections to a partner's server.
type connections struct {
	*fake
	mu sync.Mutex
	at []time.Duration
}

func (c *connections) dialer(start time.Time) Dialer {
	return func(context.Context) (Session, error) {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.at = append(c.at, time.Since(start))
		return c.fake, nil
	}
}

func (c *connections) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.at)
}

// The interval of an endpoint is the partner's: three replicas connect to its server as often as
// one does, and a file still waits for two polls only.
func TestReplicasPollAnEndpointOnceAnInterval(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		server := &connections{fake: newFake(map[string]string{"/out/a.edi": "a"})}
		leases := &lease.Memory{}
		delivered := map[string]time.Duration{}
		var mu sync.Mutex
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		for r := range 3 {
			p := &Poller{Endpoint: "partner", Dial: server.dialer(start), Dir: "/out", Archive: &archive.Memory{}, Leases: leases,
				Owner: fmt.Sprint("replica-", r),
				Deliver: func(_ context.Context, r Received) error {
					mu.Lock()
					defer mu.Unlock()
					delivered[r.RemotePath] = time.Since(start)
					return nil
				}}
			wg.Go(func() { _ = p.Run(ctx, 5*time.Minute, func(err error) { t.Error(err) }) })
			time.Sleep(time.Minute)
		}
		time.Sleep(57*time.Minute - time.Second)
		stop()
		wg.Wait()
		if n := server.count(); n != 12 {
			t.Errorf("%d connections in an hour with an interval of 5 minutes: %v", n, server.at)
		}
		if at := delivered["/out/a.edi"]; at != 5*time.Minute {
			t.Errorf("the file was taken at %v, want the second poll", at)
		}
	})
}

// A partner over its quota is not asked again by each replica in turn: the file would be
// downloaded again and refused again.
func TestReplicasShareTheWaitTheIntakeAskedFor(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		server := &connections{fake: newFake(map[string]string{"/out/a.edi": "a"})}
		leases := &lease.Memory{}
		quota := retry.After(errors.New("the partner's quota"), 6*time.Hour)
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		for r := range 3 {
			p := &Poller{Endpoint: "partner", Dial: server.dialer(start), Dir: "/out", Archive: &archive.Memory{}, Leases: leases,
				Owner: fmt.Sprint("replica-", r), TakeUnstable: true,
				Deliver: func(context.Context, Received) error { return quota }}
			wg.Go(func() { _ = p.Run(ctx, time.Minute, nil) })
		}
		time.Sleep(10 * time.Minute)
		started := server.count() // each replica that starts may ask once
		time.Sleep(5 * time.Hour)
		if n := server.count(); n != started || n > 3 {
			t.Errorf("%d connections, %d of them in the first minutes: %v", n, started, server.at)
		}
		stop()
		wg.Wait()
	})
}
