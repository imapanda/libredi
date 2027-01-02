package service

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
)

// The files for the users of our SFTP gateway, which go into their out folders
// (docs/sftp-gateway.md, "Files for a partner").

// outboxes is what the service keeps about them.
type outboxes struct {
	untaken, oldest *obs.Metric // of the files nobody took, by endpoint and environment; nil without metrics

	api   *sftpgateway.API
	users map[string][]string // the gateway's users, by senderKey of their endpoint

	mu   sync.Mutex
	said map[string]time.Time // endpoint -> when the log last said that its files wait for the gateway
}

// gatewayAPI is SFTPGo's API as the connectors call it. It is on the private network, like the api: not
// a partner's destination.
func gatewayAPI(sw *SweepConfig, getenv func(string) string) (*sftpgateway.API, error) {
	key, err := sw.APIKey.Resolve(getenv)
	if err != nil {
		return nil, fmt.Errorf("sftpGateway.sweep: %w", err)
	}
	key = bytes.TrimSpace(key) // a key read from a file usually ends with a new line
	return &sftpgateway.API{URL: sw.URL, Key: key, Account: sw.Account, Client: sftpgateway.NewClient()}, nil
}

// addOutboxes makes the out folder of each user of the SFTP gateway a destination, under the name of the
// api endpoint its uploads are recorded through: an endpoint is the partner's account on the gateway,
// where its files come from and where those for it go. It takes the connectors' own account there.
func (s *Service) addOutboxes(cfg *Config, api *sftpgateway.API, metrics *obs.Registry, leaser lease.Leaser, owner string) {
	if api.Account == "" {
		return // said when the sweeper starts
	}
	users, delivered := map[string][]string{}, map[string]string{}
	for user, endpoint := range cfg.SFTPGateway.Endpoints {
		key := senderKey(cfg.GatewayEnvironment(user), endpoint)
		users[key] = append(users[key], user)
	}
	s.outboxes.api, s.outboxes.users = api, users
	for key, of := range users {
		if s.senders[key] != nil {
			continue // an endpoint of this configuration has the name: it is the destination
		}
		if len(of) > 1 {
			slices.Sort(of)
			s.log.Warn("users of the SFTP gateway share an api endpoint, so no file can be delivered to it: give each its own",
				"endpoint", key, "users", strings.Join(of, ", "))
			continue
		}
		if s.shadow != "" { // in shadow mode nothing reaches anyone: our gateway is where partners look
			environment, _, _ := strings.Cut(key, "/")
			s.senders[key] = func(ctx context.Context, d Delivery) error { return s.writeShadow(ctx, environment, d) }
			continue
		}
		pusher := &remote.Pusher{Dial: api.Outbox(of[0]), Dir: sftpgateway.OutDir, Archive: s.archive,
			Retry: retry.Policy{MaxAttempts: 2, Initial: time.Second, Max: 5 * time.Second}} // the job retries too
		s.senders[key] = func(ctx context.Context, d Delivery) error {
			_, err := pusher.Push(ctx, d.FileName, archive.Ref(d.Ref))
			if err != nil && !retry.IsPermanent(err) {
				return gatewayError{err, api.Resting()}
			}
			return err
		}
		delivered[of[0]] = key
		environment, endpoint, _ := strings.Cut(key, "/")
		s.endpoint(environment, endpoint).destination()
	}
	if len(delivered) > 0 {
		if metrics != nil {
			s.outboxes.untaken = metrics.Gauge("libredi_sftp_gateway_untaken_files", "Files delivered into the out folder of a user of the SFTP gateway that it has not taken and deleted, at the last look, every hour", "endpoint", "environment").AtMost(max(obs.MostSeries, len(delivered)))
			s.outboxes.oldest = metrics.Gauge("libredi_sftp_gateway_oldest_untaken_seconds", "Age of the oldest of them; 0 when none waits", "endpoint", "environment").AtMost(max(obs.MostSeries, len(delivered)))
		}
		s.watchOutboxes(cfg.Intake.Environment+":"+api.URL, api, delivered, leaser, owner)
	}
}

// Gateway is the SFTP gateway as the deliveries reach it, and its users by the environment and the name of
// their endpoint ("test/retail-sftp"), for the connection test of an account there; nil without a gateway
// or an account of the connectors on it.
func (s *Service) Gateway() (api *sftpgateway.API, users map[string][]string) {
	return s.outboxes.api, s.outboxes.users
}

// gatewayError is a delivery into an out folder of the SFTP gateway that fails for what may pass: the
// gateway is stopped, full, refuses the connectors, or has no such folder yet. rest is how long no
// delivery calls it.
type gatewayError struct {
	error
	rest time.Duration
}

func (g gatewayError) Unwrap() error { return g.error }

const (
	// gatewayFor is how long a file waits for the gateway, from when its delivery was asked for.
	gatewayFor = 24 * time.Hour
	// gatewaySaid is how often the log says that files wait for it, for each endpoint.
	gatewaySaid = 10 * time.Minute
)

// waitForGateway gives back a job whose delivery met a gatewayError, its attempt not counted: the gateway
// is ours, so its outage, of a minute or of a night, fails no message. Any other error is returned as is,
// and so is this one after gatewayFor: the job then runs out of attempts.
func (s *Service) waitForGateway(ctx context.Context, job jobs.ClaimedJob, endpoint string, err error) error {
	var ours gatewayError
	waited := time.Since(job.EnqueuedAt)
	if !errors.As(err, &ours) || ctx.Err() != nil || job.EnqueuedAt.IsZero() || waited >= gatewayFor {
		return err
	}
	now := s.clock()
	o := &s.outboxes
	o.mu.Lock()
	if o.said == nil {
		o.said = map[string]time.Time{}
	}
	say := now.Sub(o.said[endpoint]) >= gatewaySaid
	if say {
		o.said[endpoint] = now
	}
	o.mu.Unlock()
	if say {
		obs.LogWarn(ctx, s.log, "files for a user of the SFTP gateway wait: it does not take them now (said every 10 minutes for each endpoint)", ours.error,
			"endpoint", endpoint, "waitedSeconds", int(waited.Seconds()))
	}
	return retry.After(fmt.Errorf("%w: %w", jobs.ErrBusy, ours.error),
		ours.rest+giveBackDelay(cmp.Or(s.foreignDelay, jobs.DefaultBusyDelay), waited))
}

const (
	// untakenInterval is how often the out folders of the gateway are looked at, and untakenFor how
	// long a file waits there before the log says it, once a day: a weekend, and the Monday morning.
	untakenInterval = time.Hour
	untakenFor      = 3 * 24 * time.Hour
)

// watchOutboxes looks at the out folders of users, each with the key of its endpoint (senderKey), for the
// files nobody takes: for Libredi they are delivered, and nothing else tells a partner that stopped
// coming. One replica does it.
func (s *Service) watchOutboxes(gateway string, api *sftpgateway.API, users map[string]string, leaser lease.Leaser, owner string) {
	names := slices.Sorted(maps.Keys(users))
	said := map[string]time.Time{}
	set := func(user string, files int, age time.Duration) {
		if s.outboxes.untaken != nil {
			environment, endpoint, _ := strings.Cut(users[user], "/")
			s.outboxes.untaken.Set(float64(files), endpoint, environment)
			s.outboxes.oldest.Set(age.Seconds(), endpoint, environment)
		}
	}
	key := "sftp-gateway-out:" + gateway
	look := func(ctx context.Context) ([]dropfolder.Received, error) {
		err := lease.Hold(ctx, leaser, key, owner, time.Minute, func(ctx context.Context, h *lease.Held) error {
			defer h.Rest(untakenInterval)
			found, err := api.Untaken(ctx, names)
			now := s.clock()
			for _, u := range found {
				age := time.Duration(0)
				if u.Files > 0 {
					age = max(now.Sub(u.Oldest), 0)
				}
				set(u.User, u.Files, age)
				if age >= untakenFor && now.Sub(said[u.User]) >= 24*time.Hour {
					said[u.User] = now
					s.log.Warn("files wait in the out folder of a user of the SFTP gateway, which has not taken them, or does not delete what it takes: for Libredi they are delivered (docs/sftp-gateway.md#files-for-a-partner-the-out-folder)",
						"user", u.User, "files", u.Files, "oldestSeconds", int(age.Seconds()))
				}
			}
			return err
		})
		if errors.Is(err, lease.ErrHeld) { // the replica that looks says them
			for _, user := range names {
				set(user, 0, 0)
			}
		}
		return nil, err
	}
	s.pollers = append(s.pollers, func(ctx context.Context) {
		s.every(ctx, leaser, key, owner, untakenInterval, "sftp-gateway", func() {}, look)
	})
}
