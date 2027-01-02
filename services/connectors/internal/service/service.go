package service

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"math/rand/v2"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	genjobs "github.com/imapanda/libredi/services/connectors/internal/generated/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/quarantine"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/sealedstore"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// DeliverJobType is the job the connectors service takes from its queue.
const (
	DeliverJobType    = "transport.deliver"
	DeliverJobVersion = 1
	DefaultQueue      = "connectors_deliver"
)

// Service runs the pollers and the job consumer of one replica.
type Service struct {
	log      *slog.Logger
	pollers  []func(ctx context.Context)
	consumer *jobs.Consumer
	queue    jobs.Queue
	queueNm  string
	senders  map[string]sender // by senderKey: an endpoint is reached in its environment only
	// failures keeps the failures of the files of the source endpoints, and their quarantine
	// (#275): in the database, for every replica; in memory without one.
	failures quarantine.Store
	archive  archive.Archive
	closers  []func()
	now      func() time.Time
	metrics  *serviceMetrics
	hook     http.Handler // SFTPGo's upload action, when configured
	// serves are the environments of the destinations here: a job of another environment is
	// left to the deployment that serves it (#437), for foreignWait at most, coming back after
	// giveBackDelay.
	serves       map[string]bool
	foreignWait  time.Duration
	foreignDelay time.Duration

	checker     *certcheck.Checker // nil without endpoints to check
	perEndpoint int                // deliveries to one endpoint at once, per replica
	slotsMu     sync.Mutex
	busy        map[string]int       // endpoint -> deliveries running
	fullSince   map[string]time.Time // endpoint -> since when all its slots are taken, none freed
	lastCheck   map[string]time.Time // endpoint -> last check asked by a refused transfer
	gatewaySaid map[string]time.Time // endpoint -> when the log last said that its files wait for the gateway
	checks      sync.WaitGroup       // the checks refused transfers started, which Run waits for
	stopChecks  context.CancelFunc   // ends them when the service stops
	checksCtx   context.Context
}

// sender sends one archived file to one destination.
type sender func(ctx context.Context, d Delivery) error

// Delivery is one transport.deliver job, decoded.
type Delivery struct {
	MessageID   string
	Endpoint    string `json:"endpoint"`
	FileName    string `json:"fileName"`
	Ref         string `json:"archiveSha256"`
	ContentType string `json:"contentType,omitempty"`
	// Subject is the subject of a mail whose endpoint has none (#472): an alert's.
	Subject string `json:"subject,omitempty"`
}

// Options lets tests replace the parts that need the outside world.
type Options struct {
	Queue   jobs.Queue    // instead of pgmq on Config.Database
	Metrics *obs.Registry // where to count jobs, files and queues; nil counts nothing
	// Secrets opens the endpoints' stored secrets ({"stored": "<field>"}); see
	// NewSecretStore. Needed when an endpoint has one.
	Secrets SecretOpener
	// ForeignDelay is the least a job of an environment served by another deployment waits
	// before it is claimed again; jobs.DefaultBusyDelay when zero.
	ForeignDelay time.Duration
}

// SecretOpener opens the secret stored in a field of an endpoint (sealedstore.Store).
type SecretOpener interface {
	Open(ctx context.Context, endpointID, field string) ([]byte, error)
}

// NewSecretStore builds the store of the endpoints' sealed secrets: the database of the
// configuration and the private sealing keys of LIBREDI_SEAL_PRIVATE_KEYS. It returns nil, with
// no error, when
// the configuration has no database or no stored secret and the keyring is not set; a keyring
// that is set but bad is an error, and so is a stored secret without a keyring. The close
// function releases the connections.
func NewSecretStore(ctx context.Context, cfg *Config, getenv func(string) string) (*sealedstore.Store, func(), error) {
	needed := cfg.HasStoredSecrets()
	value := getenv(secret.KeysVariable)
	if cfg.Database.IsZero() || (!needed && strings.TrimSpace(value) == "") {
		return nil, func() {}, nil
	}
	ring, err := secret.ParseKeyring(value)
	if err != nil {
		return nil, nil, err
	}
	// The api's public key, when the connectors have it too: a pair that does not match would
	// only show when a value stored since does not open.
	if public := getenv("LIBREDI_SEAL_PUBLIC_KEY"); strings.TrimSpace(public) != "" && !ring.MatchesPublicKey(public) {
		return nil, nil, fmt.Errorf("LIBREDI_SEAL_PUBLIC_KEY is not the public key of the current key of %s: set it, for the api and the connectors, to what 'connectors seal-public-key' prints", secret.KeysVariable)
	}
	dsn, err := cfg.Database.Resolve(getenv)
	if err != nil {
		return nil, nil, err
	}
	// The stored secrets are read at start and when an endpoint changes: two connections are plenty.
	pool, err := newPool(ctx, string(dsn), sealedStoreConnections)
	if err != nil {
		return nil, nil, fmt.Errorf("database: %w", err)
	}
	// The environment each endpoint id serves, as the configuration says; an id that two endpoints
	// of different environments name serves neither.
	environments := map[string]string{}
	for _, e := range cfg.Endpoints {
		if e.ID == "" {
			continue
		}
		env := cfg.EndpointEnvironment(e)
		if before, seen := environments[e.ID]; seen && before != env {
			env = "two environments"
		}
		environments[e.ID] = env
	}
	return &sealedstore.Store{DB: pool, Keyring: ring, Environments: environments}, pool.Close, nil
}

// openStored opens the stored secrets of e, in place. A failure names the endpoint, the field
// and the code, never a value.
func openStored(ctx context.Context, e *Endpoint, opener SecretOpener) error {
	fields := secret.StoredFields(e)
	if len(fields) == 0 {
		return nil
	}
	if opener == nil {
		return errors.New("stored secrets need a database and " + secret.KeysVariable)
	}
	var errs []error
	opened := map[string][]byte{}
	for _, field := range fields {
		value, err := opener.Open(ctx, e.ID, field)
		if err != nil {
			errs = append(errs, fmt.Errorf("stored secret %q (%s): %w", field, secret.CodeOf(err), err))
			continue
		}
		opened[field] = value
	}
	if err := errors.Join(errs...); err != nil {
		return err
	}
	return secret.OpenStored(e, func(field string) ([]byte, error) { return opened[field], nil })
}

type serviceMetrics struct {
	received, delivered, pollErrors, depth, oldest, certDays, untrusted, swept, tooLarge, quarantined *obs.Metric
	disabled, unswept, intakeRefusals, mailsRefused, uploads, waiting, oldestWaiting                  *obs.Metric
	untaken, oldestUntaken                                                                            *obs.Metric
}

func newServiceMetrics(r *obs.Registry) *serviceMetrics {
	if r == nil {
		return nil
	}
	// The endpoint label is the name from the configuration, a bounded set.
	return &serviceMetrics{
		received:       r.Counter("libredi_connector_files_received_total", "Files received from an endpoint and recorded by the intake", "endpoint"),
		delivered:      r.Counter("libredi_connector_files_delivered_total", "Files delivered to an endpoint", "endpoint"),
		pollErrors:     r.Counter("libredi_connector_poll_errors_total", "Polls or scans of an endpoint that failed", "endpoint"),
		depth:          r.Gauge("libredi_queue_depth", "Messages waiting in a queue", "queue"),
		oldest:         r.Gauge("libredi_queue_oldest_message_age_seconds", "Age of the oldest message waiting in a queue", "queue"),
		certDays:       r.Gauge("libredi_connector_certificate_days_left", "Days before the TLS certificate of an endpoint expires", "endpoint", "environment"),
		untrusted:      r.Gauge("libredi_connector_endpoint_untrusted", "1 while the host key or the certificate of an endpoint is refused", "endpoint", "environment"),
		swept:          r.Counter("libredi_sftp_gateway_swept_total", "Files a failed hook call left in an in folder of the SFTP gateway, by what the sweeper did", "outcome"),
		intakeRefusals: r.Counter("libredi_connector_intake_refusals_total", "Files of an endpoint left at their source because the api refused the connectors rather than the file: their token, or what the configuration says", "endpoint", "environment"),
		// The reasons are a bounded set (email.Refusal).
		mailsRefused:  r.Counter("libredi_connector_mails_refused_total", "Mails of a mailbox refused for their sender, by reason: not in allowedSenders, or why the receiving mail server does not vouch for it", "endpoint", "reason"),
		unswept:       r.Gauge("libredi_sftp_gateway_unswept_users", "Users of the SFTP gateway the sweeper cannot look at, SFTPGo refusing it or having no in folder for them: an upload whose hook call failed stays there"),
		uploads:       r.Counter("libredi_sftp_gateway_uploads_total", "Calls of the SFTP gateway's hook, by how they ended: recorded, refused for good, unnamed (sftpGateway.endpoints does not name the user, so nothing takes its files), failed or crowded (the sweeper sends those two again), denied (the password of the rules is not the connectors'), invalid (not a call of the rules) or skipped (a name that is not a file to record)", "outcome"),
		waiting:       r.Gauge("libredi_sftp_gateway_waiting_files", "Files of the SFTP gateway's users that wait to be sent again after a failed hook call, at the last sweep"),
		untaken:       r.Gauge("libredi_sftp_gateway_untaken_files", "Files delivered into the out folder of a user of the SFTP gateway that it has not taken and deleted, at the last look, every hour", "endpoint", "environment"),
		oldestUntaken: r.Gauge("libredi_sftp_gateway_oldest_untaken_seconds", "Age of the oldest of them; 0 when none waits", "endpoint", "environment"),
		oldestWaiting: r.Gauge("libredi_sftp_gateway_oldest_waiting_seconds", "Age of the oldest file that waits to be sent again after a failed hook call, at the last sweep; 0 when none does"),
		tooLarge:      r.Counter("libredi_connector_files_too_large_total", "Files over the maxFileBytes of their endpoint, left at their source", "endpoint"),
		quarantined:   r.Counter("libredi_connector_files_quarantined_total", "Files of a source endpoint set aside: refused for good, or failed too many polls in a row", "endpoint", "code"),
		disabled:      r.Gauge("libredi_connector_endpoint_disabled", "1 for an endpoint left off because its configuration cannot be used", "endpoint", "environment"),
	}
}

func (m *serviceMetrics) inc(c func(*serviceMetrics) *obs.Metric, label string) {
	if m != nil {
		c(m).Inc(label)
	}
}

func (m *serviceMetrics) incPair(c func(*serviceMetrics) *obs.Metric, a, b string) {
	if m != nil {
		c(m).Inc(a, b)
	}
}

// New builds the service: it reads every secret and checks every endpoint now, so a
// configuration mistake stops the start-up instead of failing hours later.
func New(ctx context.Context, cfg *Config, getenv func(string) string, log *slog.Logger, opt Options) (*Service, error) {
	// The archive takes no file larger than the largest an endpoint or the SFTP gateway may take:
	// a writer that forgets its own limit still cannot fill the disk with one file.
	largest := int64(DefaultMaxFileBytes)
	for _, e := range cfg.Endpoints {
		largest = max(largest, e.MaxFile())
	}
	s := &Service{log: log, senders: map[string]sender{}, archive: &archive.Filesystem{Root: cfg.ArchiveDir, MaxSize: largest}, now: time.Now,
		metrics: newServiceMetrics(opt.Metrics)}
	owner := cfg.ReplicaID
	if owner == "" {
		host, err := os.Hostname()
		if err != nil {
			return nil, err
		}
		owner = host
	}

	var leaser lease.Leaser = &lease.Memory{}
	queue := opt.Queue
	if !cfg.Database.IsZero() {
		dsn, err := cfg.Database.Resolve(getenv)
		if err != nil {
			return nil, err
		}
		pgcfg, err := pgx.ParseConfig(string(dsn))
		if err != nil {
			return nil, fmt.Errorf("database: %w", err)
		}
		leases := &lease.Postgres{Config: pgcfg}
		leaser = leases
		s.closers = append(s.closers, leases.Close)
		// One pool for the files set aside (short statements) and, with deliveries, the deliver queue.
		size := int32(quarantineConnections)
		if cfg.Deliver != nil {
			size += deliverConnections(cfg.Deliver.Concurrency)
		}
		pool, err := newPool(ctx, string(dsn), size)
		if err != nil {
			return nil, fmt.Errorf("database: %w", err)
		}
		s.closers = append(s.closers, pool.Close)
		s.failures = &quarantine.Postgres{Pool: pool}
		if queue == nil && cfg.Deliver != nil {
			queue = &jobs.Postgres{Pool: pool}
		}
	} else {
		log.Warn("no database: leases hold within this replica only; run a single replica")
	}

	var in *intake.Client
	if cfg.Intake != nil {
		var err error
		if in, err = newIntake(cfg.Intake, getenv, s.intakeAnswered); err != nil {
			return nil, err
		}
		s.startRefusals(cfg)
	}

	var gateway *sftpgateway.API // the SFTP gateway's, for the sweeper and the out folders
	if g := cfg.SFTPGateway; g != nil && in != nil {
		password, err := g.Password.Resolve(getenv)
		if err != nil {
			return nil, fmt.Errorf("sftpGateway: %w", err)
		}
		gatewayIntake := &sftpgateway.APIIntake{Client: in, Endpoints: g.Endpoints, Partners: g.Partners,
			Environment: cfg.GatewayEnvironment}
		if s.metrics != nil { // at zero: Prometheus sees the first of each (startRefusals)
			for _, o := range sftpgateway.Outcomes {
				s.metrics.uploads.Add(0, string(o))
			}
		}
		s.hook = &sftpgateway.Hook{
			Log:      log.With("component", "sftp-gateway-hook"),
			Intake:   gatewayIntake,
			Archive:  s.archive,
			Username: g.Username,
			Password: password,
			Answered: func(o sftpgateway.Outcome) {
				s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.uploads }, string(o))
			},
			Refused: func(user string, err error) {
				if errors.Is(err, sftpgateway.ErrUnnamedUser) {
					log.Error("an upload of an SFTPGo user that sftpGateway.endpoints does not name is refused: it waits there until the user is named, then the sweeper records it",
						"user", user)
					return
				}
				obs.LogError(context.Background(), log, "an upload is refused for good by the intake", err, "user", user)
			},
		}
		if sw := g.Sweep; sw != nil {
			if gateway, err = gatewayAPI(sw, getenv); err != nil {
				return nil, err
			}
			s.addSweeper(cfg.Intake.Environment, g, sw, gateway, gatewayIntake, leaser, owner)
		}
	}

	var errs []error
	for _, e := range cfg.Endpoints {
		if err := openStored(ctx, &e, opt.Secrets); err != nil {
			errs = append(errs, fmt.Errorf("endpoint %q: %w", e.Name, err))
			continue
		}
		if e.Environment == "" {
			// Not an error, as configurations of one environment have none: said, as a production
			// endpoint written without it would serve test.
			log.Warn("an endpoint names no environment: it serves intake.environment's", "endpoint", e.Name,
				"environment", cfg.EndpointEnvironment(e))
		}
		if err := s.addEndpoint(e, cfg.EndpointEnvironment(e), getenv, in, leaser, owner); err != nil {
			errs = append(errs, fmt.Errorf("endpoint %q: %w", e.Name, err))
		}
	}
	s.serves = map[string]bool{}
	for key := range s.senders {
		env, _, _ := strings.Cut(key, "/")
		s.serves[env] = true
	}
	// After serves: one production user on the gateway of a test deployment does not make it the one
	// that fails production's other deliveries.
	if gateway != nil {
		s.addOutboxes(cfg, gateway, leaser, owner)
	}
	if err := errors.Join(errs...); err != nil {
		s.Close()
		return nil, err
	}

	if cc := cfg.CertificateCheck; cc == nil || !cc.Off {
		targets, err := certTargets(cfg)
		if err != nil {
			s.Close()
			return nil, err
		}
		if len(targets) > 0 {
			interval := 12 * time.Hour
			if cc != nil && cc.Interval != 0 {
				interval = time.Duration(cc.Interval)
			}
			env, console := "production", "http://localhost:8080"
			if cc != nil && cc.Environment != "" {
				env = cc.Environment
			}
			if cc != nil && cc.ConsoleURL != "" {
				console = cc.ConsoleURL
			}
			checker := &certcheck.Checker{Targets: targets, Alerts: certcheck.LogAlerts{Log: log}, Environment: env,
				ConsoleURL: console, Leases: leaser, Owner: owner, Log: log}
			if s.metrics != nil {
				checker.Expiry, checker.Untrusted = s.metrics.certDays, s.metrics.untrusted
			}
			s.checker = checker
			s.pollers = append(s.pollers, func(ctx context.Context) { checker.Run(ctx, interval) })
		}
	}

	if cfg.Deliver != nil {
		s.queueNm = cfg.Deliver.Queue
		if s.queueNm == "" {
			s.queueNm = DefaultQueue
		}
		if pg, ok := queue.(*jobs.Postgres); ok {
			// The migrations create the queues and grant this role its rights; the service
			// only checks they are there, and says so clearly when they are not.
			if err := pg.CheckQueues(ctx, s.queueNm, s.queueNm+jobs.DeadLetterSuffix, ResultQueue); err != nil {
				s.Close()
				return nil, err
			}
		}
		s.queue = queue
		s.perEndpoint = cfg.Deliver.PerEndpoint
		s.foreignWait = cmp.Or(time.Duration(cfg.Deliver.ForeignWait), DefaultForeignWait)
		s.foreignDelay = cmp.Or(opt.ForeignDelay, jobs.DefaultBusyDelay)
		c, err := jobs.NewConsumer(jobs.Options{Queue: queue, Queues: []string{s.queueNm},
			Handler: s.handle, Concurrency: cfg.Deliver.Concurrency, Logger: log, Result: s.result, Metrics: opt.Metrics})
		if err != nil {
			s.Close()
			return nil, err
		}
		s.consumer = c
	}
	return s, nil
}

// maxGiveBackDelay bounds the wait of a job given back before it is offered again.
const maxGiveBackDelay = time.Minute

// giveBackDelay is how long a job given back (its endpoint busy, or for another deployment)
// waits before it is offered again: base at first, then a tenth of how long it has waited, a
// minute at most, with as much again at random. A backlog of jobs that cannot go yet then takes
// the workers and the database less and less often.
func giveBackDelay(base, waited time.Duration) time.Duration {
	d := max(base, min(waited/10, maxGiveBackDelay))
	return d + rand.N(d)
}

// senderKey names a destination: its environment and its name (#437).
func senderKey(environment, name string) string { return environment + "/" + name }

func (s *Service) addEndpoint(e Endpoint, env string, getenv func(string) string, in *intake.Client, leaser lease.Leaser, owner string) error {
	received := func(ctx context.Context, f receivedFile) error {
		// A file found on a partner's server starts a trace, which the intake continues.
		trace := obs.NewTrace()
		log := s.log.With(obs.WorkFields(trace, "", "")...).With("endpoint", e.Name)
		recorded, err := receive(obs.WithTrace(ctx, trace), in, env, e.Name, e.Partner, f)
		if err != nil {
			obs.LogWarn(ctx, log, intakeFailure(err), err)
			return err
		}
		if recorded.Earlier {
			// Not taken away from its source the last time, or sent again as it was, its time
			// included: nothing new is recorded, and this line is its only trace (#579).
			log.Info("a file recorded already was received again: no new message", "size", f.size,
				"messageId", recorded.MessageID)
			return nil
		}
		s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.received }, e.Name)
		log.Info("file received", "size", f.size)
		log.Debug("file received", "remoteName", f.remoteName, "archiveSha256", string(f.ref))
		return nil
	}
	// A file that keeps failing, or that the intake refuses for good, is set aside, logged once
	// and counted (#275).
	maxFailures := 0
	if e.Poll != nil {
		maxFailures = e.Poll.MaxFailures
	}
	if s.failures == nil {
		s.failures = &quarantine.Memory{}
	}
	setAside := &quarantine.Policy{Store: s.failures, MaxFailures: maxFailures,
		Quarantined: func(k quarantine.Key, code, where string) {
			s.metrics.incPair(func(m *serviceMetrics) *obs.Metric { return m.quarantined }, e.Name, code)
			s.log.Error("a file set aside: it is not taken again until a person releases it or it changes",
				"endpoint", e.Name, "code", code, "size", k.Size, "movedAside", where != "")
			s.log.Debug("a file set aside", "endpoint", e.Name, "remoteName", k.Name, "to", where)
		},
		StoreFailed: func(err error) {
			s.log.Warn("could not read or record the failures of a file: it is handled as if it had none",
				"endpoint", e.Name, "error", err.Error())
		}}
	// A file over the endpoint's maximum stays at its source, reported once until it changes.
	tooLarge := func(remotePath string, size int64) {
		s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.tooLarge }, e.Name)
		s.log.Error("a file over the maximum of its endpoint is left at its source", "endpoint", e.Name,
			"size", size, "maxFileBytes", e.MaxFile())
		s.log.Debug("a file over the maximum of its endpoint is left at its source", "endpoint", e.Name,
			"remoteName", remotePath)
	}
	onError := func(err error) {
		s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.pollErrors }, e.Name)
		obs.LogError(context.Background(), s.log, "poll failed", err, "endpoint", e.Name)
		s.refused(env, e.Name, err)
	}
	switch e.Kind {
	case KindSFTP, KindFTP:
		var dial remote.Dialer
		var err error
		if e.SFTP != nil {
			dial, err = e.SFTP.Dialer(getenv)
		} else {
			dial, err = e.FTP.Dialer(getenv)
		}
		if err != nil {
			return err
		}
		if p := e.Poll; p != nil {
			// The lease is the endpoint's in its environment: a name may be used in both.
			poller := &remote.Poller{Endpoint: senderKey(env, e.Name), Dial: dial, Dir: p.Dir, Pattern: p.Pattern, MoveTo: p.MoveTo,
				Archive: archive.Limit(s.archive, e.MaxFile()), MaxSize: e.MaxFile(), TooLarge: tooLarge,
				Quarantine: setAside, QuarantineDir: p.QuarantineDir,
				Leases: leaser, Owner: owner,
				Deliver: func(ctx context.Context, r remote.Received) error {
					return received(ctx, receivedFile{r.RemotePath, writtenAt(r.ModTime), r.Ref, r.Size})
				}}
			s.pollers = append(s.pollers, func(ctx context.Context) {
				if err := poller.Run(ctx, time.Duration(p.Interval), onError); err != nil {
					obs.LogError(ctx, s.log, "polling stopped: fix the endpoint's configuration and restart", err, "endpoint", e.Name)
				}
			})
		}
		if e.Push != nil {
			pusher := &remote.Pusher{Dial: dial, Dir: e.Push.Dir, Archive: s.archive,
				Retry: retry.Policy{MaxAttempts: 2, Initial: time.Second, Max: 5 * time.Second}} // the job retries too
			s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error {
				_, err := pusher.Push(ctx, d.FileName, archive.Ref(d.Ref))
				return err
			}
		}
	case KindFolder:
		folder := *e.Folder
		if p := e.Poll; p != nil {
			w := &dropfolder.Watcher{Config: folder, Archive: archive.Limit(s.archive, e.MaxFile()), Leases: leaser, Owner: owner,
				Environment: env, Interval: time.Duration(p.Interval), Name: e.Name, Quarantine: setAside,
				Deliver: func(ctx context.Context, r dropfolder.Received) error {
					return received(ctx, receivedFile{filepath.Join(r.Dir, r.Name), writtenAt(r.ModTime), r.Ref, r.Size})
				}}
			s.pollers = append(s.pollers, func(ctx context.Context) {
				s.every(ctx, leaser, w.LeaseKey(), owner, time.Duration(p.Interval), e.Name, w.Scan)
			})
		} else {
			s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error { return s.writeFolder(ctx, folder, d) }
		}
	case KindIMAP:
		if e.IMAP.SenderCheck() != nil {
			// A mailbox configured before its senders were checked by default: it stays off, said
			// in the log and in a gauge an alert watches, and the other endpoints run.
			s.log.Error("endpoint disabled: its senders cannot be checked; set authServId, the authserv-id of "+
				"the receiving mail server, or requireAuthentication: none, then restart",
				"endpoint", e.Name, "environment", env, "errorCode", "SENDER_CHECK_NOT_CONFIGURED")
			if s.metrics != nil {
				s.metrics.disabled.Set(1, e.Name, env)
			}
			return nil
		}
		p, err := email.NewPoller(senderKey(env, e.Name), *e.IMAP, getenv)
		if err != nil {
			return err
		}
		p.Archive, p.Leases, p.Owner = archive.Limit(s.archive, e.MaxFile()), leaser, owner
		p.Deliver = func(ctx context.Context, r email.Received) error {
			return markRefusedFile(received(ctx, receivedFile{r.Filename, "mail:" + r.MailID, r.Ref, r.Size}))
		}
		p.TooLarge = tooLarge
		p.Rejected = func(r email.Refusal) { s.mailRefused(e.Name, r) }
		if e.IMAP.Authentication() == email.AuthNone {
			s.log.Warn("the senders of this mailbox are not checked (requireAuthentication: none): "+
				"its From headers are taken as written", "endpoint", e.Name)
		}
		interval := time.Duration(e.Poll.Interval)
		s.pollers = append(s.pollers, func(ctx context.Context) {
			if err := p.Run(ctx, interval, onError); err != nil {
				obs.LogError(ctx, s.log, "polling stopped: fix the endpoint's configuration and restart", err, "endpoint", e.Name)
			}
		})
	case KindSMTP:
		snd, err := email.NewSender(e.SMTP.SMTPConfig, getenv, s.archive)
		if err != nil {
			return err
		}
		smtpEndpoint := *e.SMTP
		s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error {
			m, err := s.mail(ctx, smtpEndpoint, d)
			if err != nil {
				return err
			}
			_, err = snd.Send(ctx, m)
			return err
		}
	case KindWebhook:
		snd, err := webhook.NewSender(*e.Webhook, getenv, nil)
		if err != nil {
			return err
		}
		s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error {
			contentType := d.ContentType
			if contentType == "" {
				contentType = "application/octet-stream"
			}
			// Streamed from the archive, signed then sent: never held whole. A file the archive
			// does not have fails at once (s.open's error is permanent).
			_, err := snd.SendFrom(ctx, deliveryKey(d), contentType, func() (io.ReadCloser, error) { return s.open(ctx, d.Ref) })
			return err
		}
	}
	return nil
}

// mailRefused logs and counts a mail refused for its sender. The code and the reason are from
// bounded sets; who sent the mail and its id only go to the debug log.
func (s *Service) mailRefused(endpoint string, r email.Refusal) {
	reason := r.Reason
	if reason == "" {
		reason = "sender_not_allowed"
	}
	s.metrics.incPair(func(m *serviceMetrics) *obs.Metric { return m.mailsRefused }, endpoint, reason)
	s.log.Warn("mail refused", "endpoint", endpoint, "errorCode", r.Code, "reason", reason)
	s.log.Debug("mail refused", "endpoint", endpoint, "errorCode", r.Code, "reason", reason,
		"from", r.From, "mailMessageId", r.MessageID)
}

// intakeAnswered counts the files of an endpoint the api did not take for a reason that is not the
// files', such as the connectors' token expired: they wait at their source until a person fixes it,
// offered at each poll, and the count has an alert (#648). A count, not a gauge: another replica may
// be the one that records the file in the end, and the alert must end all the same.
func (s *Service) intakeAnswered(f intake.File, err error) {
	if s.metrics == nil {
		return
	}
	var refused *intake.StatusError
	if errors.As(err, &refused) && refused.RefusesTheCaller() {
		s.metrics.intakeRefusals.Inc(f.EndpointID, f.Environment)
	}
}

// startRefusals starts the counts of every endpoint files come from at zero: Prometheus sees an
// increase from a count it knows, not in the first one of a new series.
func (s *Service) startRefusals(cfg *Config) {
	if s.metrics == nil {
		return
	}
	for _, e := range cfg.Endpoints {
		if e.Poll != nil {
			s.metrics.intakeRefusals.Add(0, e.Name, cfg.EndpointEnvironment(e))
		}
	}
	if g := cfg.SFTPGateway; g != nil {
		for user, endpoint := range g.Endpoints {
			s.metrics.intakeRefusals.Add(0, endpoint, cfg.GatewayEnvironment(user))
		}
		if len(g.Endpoints) == 0 {
			s.metrics.intakeRefusals.Add(0, sftpgateway.DefaultEndpoint, cfg.GatewayEnvironment(""))
		}
	}
}

// every runs scan, which takes the lease key and rests, every interval until ctx is done: once an
// interval for all the replicas (lease.Every). A turn that is another replica's is silent, and no
// error stops it.
func (s *Service) every(ctx context.Context, leases lease.Leaser, key, owner string, interval time.Duration, name string,
	scan func(context.Context) ([]dropfolder.Received, error)) {
	_ = lease.Every(ctx, leases, key, owner, interval, func(ctx context.Context) (time.Duration, error) {
		_, err := scan(ctx)
		if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.pollErrors }, name)
			obs.LogError(ctx, s.log, "scan failed", err, "endpoint", name)
		}
		// The interval, or the wait the intake asked for (Retry-After), whichever is longer.
		return retry.Wait(err, interval), retry.NotPermanent(err)
	})
}

// open reads an archived file as it comes: a delivery never holds it whole. A file the archive
// does not have will not come: its error is permanent.
func (s *Service) open(ctx context.Context, ref string) (io.ReadCloser, error) {
	r, err := s.archive.Get(ctx, archive.Ref(ref))
	if errors.Is(err, archive.ErrNotFound) {
		return nil, retry.Permanent(err)
	}
	if err != nil {
		return nil, err
	}
	return corruptedIsPermanent{r}, nil
}

// corruptedIsPermanent marks the error of an archived file that no longer hashes to its
// reference as permanent: reading it again would not change it.
type corruptedIsPermanent struct{ io.ReadCloser }

func (c corruptedIsPermanent) Read(p []byte) (int, error) {
	n, err := c.ReadCloser.Read(p)
	if errors.Is(err, archive.ErrCorrupted) {
		err = retry.Permanent(err)
	}
	return n, err
}

// mail is the mail that delivers d through an smtp endpoint. The subject is the
// endpoint's, or else comes from the file name. With the inline-text body, the file is
// the body of the mail (an alert, whose text the worker archived under the subject's
// name); a file that is not text is refused, without a retry.
func (s *Service) mail(ctx context.Context, e SMTPEndpoint, d Delivery) (email.Mail, error) {
	m := email.Mail{To: e.To, Subject: e.Subject, MessageID: deliveryKey(d) + "@connectors.libredi"}
	if m.Subject == "" {
		m.Subject = d.Subject // an alert's, which its file name can only approach (#472)
	}
	if e.Body != BodyInlineText {
		if m.Subject == "" {
			m.Subject = d.FileName
		}
		m.Text = "File attached: " + d.FileName
		m.Attachments = []email.Attachment{{Filename: d.FileName, ContentType: d.ContentType, Ref: archive.Ref(d.Ref)}}
		return m, nil
	}
	if m.Subject == "" {
		m.Subject = email.SubjectFromFileName(d.FileName)
	}
	r, err := s.archive.Get(ctx, archive.Ref(d.Ref))
	if err != nil {
		if errors.Is(err, archive.ErrNotFound) {
			return m, retry.Permanent(err)
		}
		return m, err
	}
	defer func() { _ = r.Close() }()
	if m.Text, err = email.InlineText(r); errors.Is(err, email.ErrNotText) {
		return m, retry.Permanent(err)
	}
	return m, err
}

// deliveryKey names one delivery: the same on every retry of it, and another for each file
// a message delivers, to each endpoint (#424: a message can deliver a header file and a
// lines file to one ERP). It is the Idempotency-Key of a webhook and the left part of a
// mail's Message-ID, so a receiver that drops a call it already had drops only a retry.
// Each field is prefixed with its length: no field can run into the next.
func deliveryKey(d Delivery) string {
	h := sha256.New()
	for _, field := range []string{d.MessageID, d.Endpoint, d.FileName, d.Ref} {
		_, _ = fmt.Fprintf(h, "%d:%s;", len(field), field)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// writeFolder writes into an ERP drop folder. A retry that finds the same bytes in the
// folder counts as delivered, once the marker that announces them is there too in the
// marker mode (#425: the first try may have stopped between the file and its marker). Only
// the folder is looked at: a file the ERP has already taken away is written again.
func (s *Service) writeFolder(ctx context.Context, folder dropfolder.Config, d Delivery) error {
	body, err := s.open(ctx, d.Ref)
	if err != nil {
		return err
	}
	err = dropfolder.Write(ctx, folder, d.FileName, body) // streamed from the archive
	_ = body.Close()
	if !errors.Is(err, dropfolder.ErrExists) {
		return err
	}
	same, checkErr := s.sameFile(ctx, folder.Dir, d.FileName, d.Ref)
	switch {
	case checkErr != nil:
		return errors.Join(err, checkErr) // tried again: the file could not be read
	case same:
		return dropfolder.WriteMarker(ctx, folder, d.FileName)
	}
	return retry.Permanent(err) // another file under that name: a person must look
}

// sameFile reports whether the file name of a folder holds the archived file ref: the sizes
// first, then the SHA-256, read as it comes. The file is opened inside the folder, never through
// a link that leads out of it, and without waiting: a FIFO under the name is not the file. A
// file that went, or that is not a regular file, is not the same; an error reading it is
// returned, to try again.
func (s *Service) sameFile(ctx context.Context, dir, name, ref string) (bool, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false, err
	}
	defer func() { _ = root.Close() }()
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, nil
	}
	if size, ok := archive.SizeOf(ctx, s.archive, archive.Ref(ref)); ok && size != info.Size() {
		return false, nil
	}
	h := sha256.New()
	if _, err := io.Copy(h, dropfolder.ContextReader(ctx, f)); err != nil {
		return false, err
	}
	return hex.EncodeToString(h.Sum(nil)) == ref, nil
}

// decode reads a transport.deliver job: it checks the whole job against the schemas of
// contracts/jobs first (#401), then reads its envelope, with the generated checks, and its
// payload. A job that breaks the schemas is never acted on, and its error says where and why
// without quoting the job; what could be read of it is still returned, for its result.
func decode(message []byte) (genjobs.JobEnvelope, Delivery, error) {
	invalid := deliverSchemas.Check(message)
	var env genjobs.JobEnvelope
	if err := json.Unmarshal(message, &env); err != nil {
		if invalid != nil {
			return env, Delivery{}, fmt.Errorf("%w: %w", errInvalidJob, invalid)
		}
		return env, Delivery{}, fmt.Errorf("%w: envelope: %w", errInvalidJob, err)
	}
	if invalid != nil {
		// Only a delivery job's payload names a file: a job of another type or version gets no
		// result, as before #401, whatever its payload holds.
		var d Delivery
		if env.Type == DeliverJobType && env.Version == DeliverJobVersion {
			raw, _ := json.Marshal(env.Payload)
			_ = json.Unmarshal(raw, &d)
		}
		return env, d, fmt.Errorf("%w: %w", errInvalidJob, invalid)
	}
	if env.Type != DeliverJobType || env.Version != DeliverJobVersion {
		return env, Delivery{}, fmt.Errorf("%w: %s v%d", errInvalidJob, env.Type, env.Version)
	}
	// The envelope's messageId is optional in the contract; a delivery is about a message.
	if env.MessageID == nil || *env.MessageID == "" {
		return env, Delivery{}, fmt.Errorf("%w: %s is about a message: it needs a messageId", errInvalidJob, env.Type)
	}
	raw, _ := json.Marshal(env.Payload)
	var d Delivery
	if err := json.Unmarshal(raw, &d); err != nil {
		return env, d, fmt.Errorf("%w: payload: %w", errInvalidJob, err)
	}
	d.MessageID = *env.MessageID
	if dropfolder.CheckDeliveryName(d.FileName) != nil || !archive.Ref(d.Ref).Valid() || !validContentType(d.ContentType) {
		return env, d, fmt.Errorf("%w: payload fields", errInvalidJob)
	}
	return env, d, nil
}

// validContentType accepts an absent media type, or one of at most 255 bytes that parses as
// type/subtype with parameters (#472): it goes into a webhook's Content-Type and a mail.
func validContentType(v string) bool {
	if v == "" {
		return true
	}
	if len(v) > 255 {
		return false
	}
	for i := 0; i < len(v); i++ { // printable ASCII only: it goes into headers
		if v[i] < 0x20 || v[i] > 0x7e {
			return false
		}
	}
	mediaType, _, err := mime.ParseMediaType(v)
	kind, subtype, ok := strings.Cut(mediaType, "/")
	return err == nil && ok && kind != "" && subtype != "" && !strings.Contains(subtype, "/")
}

// handle runs one transport.deliver job.
func (s *Service) handle(ctx context.Context, job jobs.ClaimedJob, _ jobs.JobContext) error {
	env, d, err := decode(job.Message)
	if err != nil {
		return retry.Permanent(err)
	}
	// Only an endpoint of the job's environment: a test message never reaches production's.
	send, ok := s.senders[senderKey(string(env.Environment), d.Endpoint)]
	if !ok && !s.serves[string(env.Environment)] && s.foreignDelay > 0 &&
		!job.EnqueuedAt.IsZero() && time.Since(job.EnqueuedAt) < s.foreignWait {
		// No destination of that environment here: the job is for another deployment, which
		// serves it (one per environment, sharing the queue). Given back, its attempt not
		// counted; it fails here once no deployment took it for foreignWait, or at once when the
		// queue gives no time of sending.
		return retry.After(fmt.Errorf("%w: no destination of %s here", jobs.ErrBusy, env.Environment),
			giveBackDelay(s.foreignDelay, time.Since(job.EnqueuedAt)))
	}
	if !ok {
		for _, other := range []string{"test", "production"} {
			if _, elsewhere := s.senders[senderKey(other, d.Endpoint)]; elsewhere {
				return retry.Permanent(fmt.Errorf("%w: %q is not an endpoint of %s", errWrongEnvironment, d.Endpoint, env.Environment))
			}
		}
		return retry.Permanent(fmt.Errorf("%w: %q", errUnknownEndpoint, d.Endpoint))
	}
	release, fullFor, ok := s.slot(senderKey(string(env.Environment), d.Endpoint))
	if !ok {
		busy := fmt.Errorf("endpoint %s has all the deliveries it may take at once", d.Endpoint)
		if fullFor > MaxBusyWait {
			// No slot freed for that long: the endpoint is stuck. The job now fails as any other,
			// its attempts counted, and is dead-lettered in the end: a person sees it.
			return busy
		}
		// The job waits, its attempt not counted, and the worker goes to another endpoint's job:
		// longer the longer the endpoint has been full.
		return retry.After(fmt.Errorf("%w: %w", jobs.ErrBusy, busy), giveBackDelay(jobs.DefaultBusyDelay, fullFor))
	}
	defer release()
	if err := send(ctx, d); err != nil {
		s.refused(string(env.Environment), d.Endpoint, err)
		return s.waitForGateway(ctx, job, senderKey(string(env.Environment), d.Endpoint), err)
	}
	s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.delivered }, d.Endpoint)
	obs.Logger(ctx, s.log).Info("delivered", "endpoint", d.Endpoint, "deliveryId", job.ID, "attempt", job.Attempt)
	return nil
}

// refused checks the host key or the certificate of an endpoint at once when a transfer was
// refused for it: the alert goes out now, not at the next scheduled check, hours later.
func (s *Service) refused(environment, endpoint string, err error) {
	if s.checker == nil || !untrusted(err) {
		return
	}
	s.slotsMu.Lock()
	if s.lastCheck == nil {
		s.lastCheck = map[string]time.Time{}
	}
	if s.checksCtx == nil {
		s.checksCtx, s.stopChecks = context.WithCancel(context.Background())
	}
	key := senderKey(environment, endpoint)
	now := s.clock()
	due := now.Sub(s.lastCheck[key]) >= certcheck.OnDemandInterval
	if due {
		s.lastCheck[key] = now
	}
	base := s.checksCtx
	s.slotsMu.Unlock()
	if !due {
		return // checked a moment ago: no goroutine for each refused transfer
	}
	// Under the service: a minute at most, ended when it stops, and waited for by Run.
	s.checks.Go(func() {
		ctx, cancel := context.WithTimeout(base, time.Minute)
		defer cancel()
		if err := s.checker.CheckEndpoint(ctx, environment, endpoint); err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			obs.LogWarn(ctx, s.log, "could not check the endpoint's host key or certificate", err, "endpoint", endpoint, "environment", environment)
		}
	})
}

// endChecks ends the checks refused transfers started, and waits for them.
func (s *Service) endChecks() {
	s.slotsMu.Lock()
	stop := s.stopChecks
	s.slotsMu.Unlock()
	if stop != nil {
		stop()
	}
	s.checks.Wait()
}

func (s *Service) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

// untrusted reports whether err is a connection refused for the server's identity: a host key
// that is not the pinned one, a certificate that is not trusted.
func untrusted(err error) bool {
	var verify *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	return errors.Is(err, remote.ErrHostKey) || errors.As(err, &verify) || errors.As(err, &authority) ||
		errors.As(err, &hostname) || errors.As(err, &invalid)
}

// slot takes one of the delivery slots of an endpoint (by senderKey: its environment and name),
// without waiting: ok is false when the endpoint has all it may take, and fullFor says for how
// long no slot of it was freed. A delivery that ends frees its slot, so an endpoint that is slow
// but delivers is never taken as stuck.
func (s *Service) slot(endpoint string) (release func(), fullFor time.Duration, ok bool) {
	s.slotsMu.Lock()
	defer s.slotsMu.Unlock()
	if s.busy == nil {
		s.busy, s.fullSince = map[string]int{}, map[string]time.Time{}
	}
	if s.busy[endpoint] >= cmp.Or(s.perEndpoint, DefaultPerEndpoint) {
		now := s.clock()
		since, full := s.fullSince[endpoint]
		if !full {
			s.fullSince[endpoint], since = now, now
		}
		return nil, now.Sub(since), false
	}
	s.busy[endpoint]++
	return func() {
		s.slotsMu.Lock()
		defer s.slotsMu.Unlock()
		s.busy[endpoint]--
		delete(s.fullSince, endpoint)
	}, 0, true
}

// Run starts the pollers and the job consumer and blocks until ctx is done. Then it
// stops taking jobs, gives the running ones up to grace to finish, gives the others back,
// and waits for the pollers to return.
func (s *Service) Run(ctx context.Context, grace time.Duration) {
	var wg sync.WaitGroup
	if pruner, ok := s.failures.(interface {
		Prune(ctx context.Context, failedFor, quarantinedFor time.Duration) (int64, error)
	}); ok && len(s.pollers) > 0 {
		// The failures and the quarantine of files that went from their source are forgotten
		// after a while.
		wg.Go(func() {
			ticker := time.NewTicker(time.Hour)
			defer ticker.Stop()
			for {
				if _, err := pruner.Prune(ctx, quarantine.PruneAge, quarantine.QuarantineAge); err != nil && ctx.Err() == nil {
					obs.LogWarn(ctx, s.log, "could not prune the failures of files", err)
				}
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		})
	}
	for _, poll := range s.pollers {
		wg.Go(func() { poll(ctx) })
	}
	if s.consumer != nil {
		s.consumer.Start()
	}
	if s.metrics != nil && s.queue != nil {
		wg.Go(func() { s.watchQueue(ctx, 15*time.Second) })
	}
	environments := slices.Sorted(maps.Keys(s.serves))
	s.log.Info("connectors running", "pollers", len(s.pollers), "destinations", len(s.senders), "queue", s.queueNm,
		"environments", environments)
	<-ctx.Done()
	if s.consumer != nil {
		report := s.consumer.Stop(grace)
		s.log.Info("jobs stopped", "finished", report.Finished, "released", report.Released,
			"completing", report.Completing)
	}
	wg.Wait()
	s.endChecks()
	s.Close()
}

// watchQueue reads the depth and the oldest message of the deliver queue for the gauges.
func (s *Service) watchQueue(ctx context.Context, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		if st, err := s.queue.Stats(ctx, s.queueNm); err == nil {
			s.metrics.depth.Set(float64(st.Depth), s.queueNm)
			s.metrics.oldest.Set(float64(st.OldestAgeSeconds), s.queueNm)
		} else if ctx.Err() == nil {
			obs.LogWarn(ctx, s.log, "could not read the queue", err, "queue", s.queueNm)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Close releases the database pool.
func (s *Service) Close() {
	for _, c := range s.closers {
		c()
	}
	s.closers = nil
}

// sweepLease is the lease the sweeper of an SFTP gateway runs under: one replica sweeps it. Two
// deployments that share a database, one per environment, each have a gateway.
func sweepLease(environment string, sw *SweepConfig) string {
	return "sftp-gateway-sweep:" + environment + ":" + sw.URL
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
func (s *Service) addOutboxes(cfg *Config, api *sftpgateway.API, leaser lease.Leaser, owner string) {
	if api.Account == "" {
		return // said when the sweeper starts
	}
	users, delivered := map[string][]string{}, map[string]string{}
	for user, endpoint := range cfg.SFTPGateway.Endpoints {
		key := senderKey(cfg.GatewayEnvironment(user), endpoint)
		users[key] = append(users[key], user)
	}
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
	}
	if len(delivered) > 0 {
		s.watchOutboxes(cfg.Intake.Environment+":"+api.URL, api, delivered, leaser, owner)
	}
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
	s.slotsMu.Lock()
	if s.gatewaySaid == nil {
		s.gatewaySaid = map[string]time.Time{}
	}
	say := now.Sub(s.gatewaySaid[endpoint]) >= gatewaySaid
	if say {
		s.gatewaySaid[endpoint] = now
	}
	s.slotsMu.Unlock()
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
		if s.metrics != nil {
			environment, endpoint, _ := strings.Cut(users[user], "/")
			s.metrics.untaken.Set(float64(files), endpoint, environment)
			s.metrics.oldestUntaken.Set(age.Seconds(), endpoint, environment)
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
		s.every(ctx, leaser, key, owner, untakenInterval, "sftp-gateway", look)
	})
}

// addSweeper adds the sweeper of the SFTP gateway to the pollers (#421).
func (s *Service) addSweeper(environment string, g *SFTPGatewayConfig, sw *SweepConfig, api *sftpgateway.API, in sftpgateway.SweepIntake, leaser lease.Leaser, owner string) {
	sweeper := &sftpgateway.Sweeper{
		API:       api,
		Users:     sweepUsers(g),
		After:     time.Duration(sw.After),
		Intake:    in,
		PerMinute: sw.RequestsPerMinute,
		Archive:   s.archive,
		Log:       s.log.With("component", "sftp-gateway-sweep"),
	}
	if sw.Account == "" {
		s.log.Warn("the sweeper of the SFTP gateway has no account of its own (sftpGateway.sweep.account), so it acts as each user: the addresses, the sessions and the logins a partner is allowed apply to it too, and can keep it from a file whose hook call failed; see docs/sftp-gateway.md, \"The sweeper's account\"")
		// How SFTPGo takes each user, kept across restarts: with an account, it refuses none of them.
		if kept, ok := s.failures.(*quarantine.Postgres); ok {
			sweeper.Known = &sftpgateway.PostgresUsers{Pool: kept.Pool}
		}
	}
	interval := time.Duration(sw.Interval)
	if interval <= 0 {
		interval = time.Minute
	}
	ttl := max(2*interval, time.Minute)
	leaseKey := sweepLease(environment, sw)
	sweep := func(ctx context.Context) ([]dropfolder.Received, error) {
		err := lease.Hold(ctx, leaser, leaseKey, owner, ttl, func(ctx context.Context, h *lease.Held) error {
			defer h.Rest(interval)
			for {
				began := time.Now()
				report, err := sweeper.Sweep(ctx)
				s.swept(sweeper, report)
				// After an outage, the files that wait are more than one sweep takes: the next one starts at
				// once, as long as each takes some. It is about the users that have them, until the interval
				// is over and every user is looked at again.
				for report.More && ctx.Err() == nil && time.Since(began) < interval {
					report, err = sweeper.Continue(ctx)
					s.swept(sweeper, report)
				}
				if !report.More || ctx.Err() != nil {
					return err
				}
				if err != nil {
					obs.LogError(ctx, s.log, "scan failed", err, "endpoint", "sftp-gateway")
				}
			}
		})
		if errors.Is(err, lease.ErrHeld) && s.metrics != nil {
			s.metrics.unswept.Set(0) // the replica that sweeps says them
			s.metrics.waiting.Set(0)
			s.metrics.oldestWaiting.Set(0)
		}
		return nil, err
	}
	s.pollers = append(s.pollers, func(ctx context.Context) {
		s.every(ctx, leaser, leaseKey, owner, interval, "sftp-gateway", sweep)
	})
}

// swept counts what a sweep did, and says what still waits.
func (s *Service) swept(sweeper *sftpgateway.Sweeper, report sftpgateway.SweepReport) {
	if s.metrics == nil {
		return
	}
	for outcome, n := range map[string]int{"recorded": report.Recorded, "rejected": report.Rejected, "failed": report.Failed} {
		s.metrics.swept.Add(float64(n), outcome)
	}
	files, oldest := sweeper.Backlog()
	s.metrics.unswept.Set(float64(report.Unswept))
	s.metrics.waiting.Set(float64(files))
	s.metrics.oldestWaiting.Set(oldest.Seconds())
}

// HookPath is where SFTPGo's upload action posts (infra/sftpgo/upload-rule.json).
const HookPath = "/hooks/sftpgo/upload"

// Handler serves SFTPGo's upload hook at HookPath when it is configured, and base for
// everything else.
func (s *Service) Handler(base http.Handler) http.Handler {
	if s == nil || s.hook == nil {
		return base
	}
	mux := http.NewServeMux()
	mux.Handle(HookPath, s.hook)
	mux.Handle("/", base)
	return mux
}

// sealedStoreConnections is the size of the pool of the stored secrets.
const sealedStoreConnections = 2

// quarantineConnections is what the files set aside after failures take of the service's pool.
const quarantineConnections = 2

// deliverConnections is the size of the pool of the deliver queue: a claim, a heartbeat or the
// completion of each of the concurrency deliveries at a time, short statements, and room for the
// statistics. Without it, pgx would take the larger of 4 and the host's CPUs, not the container's.
func deliverConnections(concurrency int) int32 {
	if concurrency <= 0 {
		concurrency = 4 // the default of jobs.Consumer
	}
	return int32(min(concurrency, 64) + 2)
}

// newPool opens a pool of at most size connections: every one counts against PostgreSQL's
// max_connections, with those of the other services and replicas (docs/operations.md#connections).
func newPool(ctx context.Context, dsn string, size int32) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = size
	return pgxpool.NewWithConfig(ctx, cfg)
}
