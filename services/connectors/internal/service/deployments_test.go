package service

import (
	"context"
	"log/slog"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
)

// Two deployments, one per environment, each on its own machine, share a database (#574) and name
// their folder alike: each scans its own at its interval, and a second replica of one of them adds
// no scan.
func TestTwoDeploymentsDoNotTakeEachOthersTurns(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		leases, dir := &lease.Memory{}, t.TempDir()
		var mu sync.Mutex
		scans := map[string]int{}
		ctx, stop := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		for owner, environment := range map[string]string{"prod-1": "production", "prod-2": "production", "test-1": "test"} {
			s := &Service{log: slog.New(slog.DiscardHandler)}
			w := &dropfolder.Watcher{Config: dropfolder.Config{Dir: dir}, Archive: &archive.Memory{}, Leases: leases, Owner: owner,
				Environment: environment, Interval: 5 * time.Minute, Name: "erp-in",
				Deliver: func(context.Context, dropfolder.Received) error { return nil }}
			wg.Go(func() {
				s.every(ctx, leases, w.LeaseKey(), owner, w.Interval, func(context.Context, error) {}, func(ctx context.Context) ([]dropfolder.Received, error) {
					got, err := w.Scan(ctx)
					if err == nil {
						mu.Lock()
						scans[environment]++
						mu.Unlock()
					}
					return got, err
				})
			})
		}
		time.Sleep(time.Hour - time.Second)
		stop()
		wg.Wait()
		if scans["production"] != 12 || scans["test"] != 12 {
			t.Errorf("scans in an hour, every 5 minutes: %v", scans)
		}
	})
}

func TestEachGatewayHasItsSweep(t *testing.T) {
	gateway := &SweepConfig{URL: "http://sftp-gateway:8080"}
	if sweepLease("test", gateway) == sweepLease("production", gateway) {
		t.Error("the gateways of two deployments share one sweep")
	}
	if sweepLease("production", gateway) == sweepLease("production", &SweepConfig{URL: "http://sftp-gateway-2:8080"}) {
		t.Error("two gateways of an environment share one sweep")
	}
}
