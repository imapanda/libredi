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

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/database"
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
	// otherSenders are, for a mailbox endpoint by senderKey, the allowed senders of the other endpoints
	// on its mailbox.
	otherSenders map[string][]string
	closers      []func()
	ping         func(context.Context) error // the database, for /readyz; nil without one
	now          func() time.Time
	metrics      *serviceMetrics
	hook         http.Handler  // SFTPGo's upload action, when configured
	as2          *as2Endpoints // the AS2 gateway's side, when the deployment has one
	// serves are the environments of the destinations here: a job of another environment is
	// left to the deployment that serves it (#437), for foreignWait at most, coming back after
	// giveBackDelay.
	serves       map[string]bool
	foreignWait  time.Duration
	foreignDelay time.Duration
	elsewhere    elsewhere // the environments other deployments serve
	// shadow is the folder every delivery goes to in shadow mode (shadow.go); empty when it is off.
	shadow string

	retryFor    time.Duration // how long a delivery that fails for what may pass is tried again
	outages     outages
	checker     *certcheck.Checker // nil without endpoints to check
	perEndpoint int                // deliveries to one endpoint at once, per replica
	slotsMu     sync.Mutex
	busy        map[string]int       // endpoint -> deliveries running
	fullSince   map[string]time.Time // endpoint -> since when all its slots are taken, none freed
	lastCheck   map[string]time.Time // endpoint -> last check asked by a refused transfer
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
	// AS2 is where the folders of the AS2 gateway are, when the deployment has one (AS2FromEnv).
	AS2 *AS2Options
	// ForeignDelay is the least a job of an environment served by another deployment waits
	// before it is claimed again; jobs.DefaultBusyDelay when zero.
	ForeignDelay time.Duration
	// Shadow is the folder of the shadow mode (ShadowDir); empty, the mode is off.
	Shadow string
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
	pool, err := database.Open(ctx, string(dsn), sealedStoreConnections, database.Limits{})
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

// New builds the service: it reads every secret and checks every endpoint now, so a
// configuration mistake stops the start-up instead of failing hours later.
func New(ctx context.Context, cfg *Config, getenv func(string) string, log *slog.Logger, opt Options) (*Service, error) {
	// The archive takes no file larger than the largest an endpoint or the SFTP gateway may take:
	// a writer that forgets its own limit still cannot fill the disk with one file.
	largest := int64(DefaultMaxFileBytes)
	for _, e := range cfg.Endpoints {
		largest = max(largest, e.MaxFile())
	}
	endpoints := cfg.endpoints()
	if opt.AS2 != nil {
		endpoints += as2.MostEndpoints // in the database, and added while the service runs
	}
	s := &Service{log: log, senders: map[string]sender{}, archive: &archive.Filesystem{Root: cfg.ArchiveDir, MaxSize: largest}, now: time.Now,
		metrics: newServiceMetrics(opt.Metrics, endpoints), shadow: opt.Shadow}
	if opt.Metrics != nil {
		opt.Metrics.Gauge("libredi_connector_shadow_mode", "1 in shadow mode: every delivery goes to the shadow folder, none to its endpoint").
			Set(map[bool]float64{true: 1}[s.shadow != ""])
	}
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
		database.Configure(pgcfg, database.Limits{})
		leases := &lease.Postgres{Config: pgcfg} // one connection, whatever the endpoints
		s.closers = append(s.closers, leases.Close)
		leaser = leases
		// One pool for the files set aside (short statements) and, with deliveries, the deliver queue.
		size := int32(quarantineConnections)
		if cfg.Deliver != nil {
			size += deliverConnections(cfg.Deliver.Concurrency)
		}
		pool, err := database.Open(ctx, string(dsn), size, database.Limits{})
		if err != nil {
			return nil, fmt.Errorf("database: %w", err)
		}
		s.closers = append(s.closers, pool.Close)
		s.ping = pool.Ping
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
		if in, err = newIntake(cfg.Intake, getenv, apiCircuit(log, opt.Metrics), s.intakeAnswered); err != nil {
			return nil, err
		}
		s.startRefusals(cfg)
	}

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
				s.metrics.hooked(string(o))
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
			if err := s.addSweeper(cfg.Intake.Environment, g, sw, gatewayIntake, getenv, leaser, owner); err != nil {
				return nil, err
			}
		}
	}

	var errs []error
	s.otherSenders = cfg.otherSenders()
	for _, e := range cfg.Endpoints {
		// In shadow mode, before anything of the endpoint is read, its secrets first.
		if s.shadow != "" && s.addShadowEndpoint(e, cfg.EndpointEnvironment(e)) {
			continue
		}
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
	if opt.AS2 != nil {
		if err := s.addAS2(cfg, opt, getenv, in, leaser, owner); err != nil {
			errs = append(errs, err)
		}
	}
	s.serves = map[string]bool{}
	for key := range s.senders {
		env, _, _ := strings.Cut(key, "/")
		s.serves[env] = true
	}
	if err := errors.Join(errs...); err != nil {
		s.Close()
		return nil, err
	}

	if cc := cfg.CertificateCheck; s.shadow == "" && (cc == nil || !cc.Off) {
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
				checker.Expiry, checker.DaysLeft, checker.Untrusted = s.metrics.certExpiry, s.metrics.certDays, s.metrics.untrusted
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
		s.elsewhere.from = time.Now()
		if leases, ok := leaser.(*lease.Postgres); ok {
			there := &lease.Presence{Leases: leases}
			s.pollers = append(s.pollers, func(ctx context.Context) {
				started := time.Now()
				s.lookElsewhere(ctx, there, func() bool {
					return s.consumer.Taking(takingWithin) || time.Since(started) < takingWithin
				})
			})
		}
		s.outages.most = max(cmp.Or(cfg.Deliver.Concurrency, jobs.DefaultConcurrency)/2, 1)
		s.retryFor = cmp.Or(time.Duration(cfg.Deliver.RetryFor), DefaultRetryFor)
		c, err := jobs.NewConsumer(jobs.Options{Queue: queue, Queues: []string{s.queueNm}, RetryFor: s.retryFor, Timeout: deliveryTimeout,
			Handler: s.handle, Concurrency: cfg.Deliver.Concurrency, Logger: log, Result: s.result, Metrics: opt.Metrics,
			Busy: s.busyGroups})
		if err != nil {
			s.Close()
			return nil, err
		}
		s.consumer = c
	}
	return s, nil
}

// sessionKept is how long the session of a delivery waits for the next one. Short, as some partners
// allow an account one session at a time, which another replica may need.
const sessionKept = 2 * time.Second

// deliveryRetry is the tries of one run of a delivery: one more for a connection cut, as the job is
// tried again too.
var deliveryRetry = retry.Policy{MaxAttempts: 2, Initial: time.Second, Max: 5 * time.Second}

// deliveryTimeout bounds one run of a delivery, its tries included: a file of 50 MiB takes more than
// 5 minutes to a server 200 ms away, which acknowledges each 32 KiB before the next.
const deliveryTimeout = 15 * time.Minute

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
	counted := s.endpoint(env, e.Name)
	if e.Poll != nil {
		counted.source(time.Duration(e.Poll.Interval))
	}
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
		counted.inc(func(m *serviceMetrics) *obs.Metric { return m.received })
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
			counted.inc(func(m *serviceMetrics) *obs.Metric { return m.quarantined }, code)
			s.log.Error("a file set aside: it is not taken again until a person releases it or it changes",
				"endpoint", e.Name, "code", code, "size", k.Size, "movedAside", where != "")
			s.log.Debug("a file set aside", "endpoint", e.Name, "remoteName", k.Name, "to", where)
		},
		StoreFailed: func(err error) {
			obs.LogWarn(context.Background(), s.log, "could not read or record the failures of a file: it is handled as if it had none", err,
				"endpoint", e.Name)
		}}
	// A file over the endpoint's maximum stays at its source, reported once until it changes.
	tooLarge := func(remotePath string, size int64) {
		counted.inc(func(m *serviceMetrics) *obs.Metric { return m.tooLarge })
		s.log.Error("a file over the maximum of its endpoint is left at its source", "endpoint", e.Name,
			"size", size, "maxFileBytes", e.MaxFile())
		s.log.Debug("a file over the maximum of its endpoint is left at its source", "endpoint", e.Name,
			"remoteName", remotePath)
	}
	// A file that never stays as it is does not come in, and its source cannot say so.
	changing := func(name string, files int) {
		counted.changing(files)
		if name != "" {
			s.log.Warn("a file changes at every poll of its endpoint, for an hour or more: it is not taken until it stays as it is; a person must look at what writes it, or at the times the server gives",
				"endpoint", e.Name, "environment", env, "files", files)
			s.log.Debug("a file changes at every poll of its endpoint", "endpoint", e.Name, "environment", env, "remoteName", name)
		}
	}
	cut := func(entries int) {
		s.log.Warn("the folder of an endpoint holds more than one listing may: its first files are taken, then the others",
			"endpoint", e.Name, "environment", env, "listed", entries)
	}
	onError := func(err error) {
		if retry.IsPermanent(err) {
			counted.failed()
			counted.off()
			obs.LogError(context.Background(), s.log, "polling paused: the endpoint refuses the connectors; fix its configuration and restart, or wait for the next try",
				err, "endpoint", e.Name, "environment", env, "pauseSeconds", int(refusedPause.Seconds()))
		} else {
			counted.stopped(context.Background(), "poll failed", err)
		}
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
		pollDial := dial
		if e.Push != nil {
			pusher := &remote.Pusher{Dial: dial, Dir: e.Push.Dir, Archive: deliveries{s.archive},
				Retry: deliveryRetry, KeepOpen: sessionKept}
			s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error {
				_, err := pusher.Push(ctx, d.FileName, archive.Ref(d.Ref))
				return err
			}
			// Some servers allow an account one session, and say of a second one that its login is refused.
			pollDial = func(ctx context.Context) (remote.Session, error) {
				pusher.Close()
				return dial(ctx)
			}
		}
		if p := e.Poll; p != nil {
			// The lease is the endpoint's in its environment: a name may be used in both.
			poller := &remote.Poller{Endpoint: senderKey(env, e.Name), Dial: pollDial, Dir: p.Dir, Pattern: p.Pattern, MoveTo: p.MoveTo,
				Archive: archive.Limit(s.archive, e.MaxFile()), MaxSize: e.MaxFile(), TooLarge: tooLarge,
				Quarantine: setAside, QuarantineDir: p.QuarantineDir,
				Leases: leaser, Owner: owner, Polled: counted.polled, Changing: changing, Cut: cut, RefusedPause: refusedPause,
				Deliver: func(ctx context.Context, r remote.Received) error {
					return received(ctx, receivedFile{r.RemotePath, writtenAt(r.ModTime), r.Ref, r.Size})
				}}
			s.pollers = append(s.pollers, func(ctx context.Context) {
				_ = poller.Run(ctx, time.Duration(p.Interval), onError) // ends with ctx only
			})
		}
	case KindFolder:
		folder := *e.Folder
		if p := e.Poll; p != nil {
			w := &dropfolder.Watcher{Config: folder, Archive: archive.Limit(s.archive, e.MaxFile()), Leases: leaser, Owner: owner,
				Environment: env, Interval: time.Duration(p.Interval), Name: senderKey(env, e.Name), Quarantine: setAside, Polled: counted.polled, Changing: changing,
				Deliver: func(ctx context.Context, r dropfolder.Received) error {
					return received(ctx, receivedFile{filepath.Join(r.Dir, r.Name), writtenAt(r.ModTime), r.Ref, r.Size})
				}}
			s.pollers = append(s.pollers, func(ctx context.Context) {
				s.every(ctx, leaser, w.LeaseKey(), owner, time.Duration(p.Interval), func(ctx context.Context, err error) {
					counted.stopped(ctx, "scan failed", err)
				}, w.Scan)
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
			counted.off()
			return nil
		}
		p, err := email.NewPoller(senderKey(env, e.Name), *e.IMAP, getenv)
		if err != nil {
			return err
		}
		p.Archive, p.MaxFile, p.Leases, p.Owner = archive.Limit(s.archive, e.MaxFile()), e.MaxFile(), leaser, owner
		p.Others = s.otherSenders[senderKey(env, e.Name)]
		p.Deliver = func(ctx context.Context, r email.Received) error {
			return markRefusedFile(received(ctx, receivedFile{r.Filename, "mail:" + r.MailID, r.Ref, r.Size}))
		}
		p.TooLarge, p.Polled, p.RefusedPause = tooLarge, counted.polled, refusedPause
		p.SetAside = func() { counted.inc(func(m *serviceMetrics) *obs.Metric { return m.quarantined }, mailSetAside) }
		counted.mailbox()
		p.Rejected = func(r email.Refusal) { s.mailRefused(counted, r) }
		p.LetIn = s.resultsLetIn(counted)
		if e.IMAP.Authentication() == email.AuthNone {
			s.log.Warn("the senders of this mailbox are not checked (requireAuthentication: none): "+
				"its From headers are taken as written", "endpoint", e.Name)
		}
		interval := time.Duration(e.Poll.Interval)
		s.pollers = append(s.pollers, func(ctx context.Context) {
			_ = p.Run(ctx, interval, onError) // ends with ctx only
		})
	case KindSMTP:
		snd, err := email.NewSender(e.SMTP.SMTPConfig, getenv, deliveries{s.archive})
		if err != nil {
			return err
		}
		smtpEndpoint := *e.SMTP
		s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error {
			m, err := s.mail(ctx, smtpEndpoint, d)
			if err != nil {
				return err
			}
			m.Ending, m.Sending = jobs.NoReturn, jobs.Allow
			_, err = snd.Send(ctx, m)
			return err
		}
	case KindWebhook:
		snd, err := webhook.NewSender(*e.Webhook, getenv, nil)
		if err != nil {
			return err
		}
		snd.Retry = deliveryRetry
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
	if s.senders[senderKey(env, e.Name)] != nil {
		counted.destination()
	}
	return nil
}

// resultsLetIn counts the mails that Poller.LetIn tells of, and warns of them once a day: a server that is
// not set up right may let one in with every mail. Calls are made in turn, as a mailbox is polled.
func (s *Service) resultsLetIn(at endpointMetrics) func() {
	var warned time.Time
	return func() {
		at.inc(func(m *serviceMetrics) *obs.Metric { return m.letIn })
		if now := s.clock(); warned.IsZero() || now.Sub(warned) >= 24*time.Hour {
			warned = now
			s.log.Warn("a mail came with an Authentication-Results header of the mail server's own id, which that "+
				"server should remove: see its settings in docs/connectors.md, files in (said once a day)",
				"endpoint", at.name, "environment", at.environment, "errorCode", "OWN_RESULTS_LET_IN")
		}
	}
}

// mailRefused logs and counts a mail refused for its sender. The code and the reason are from
// bounded sets; who sent the mail and its id only go to the debug log.
func (s *Service) mailRefused(at endpointMetrics, r email.Refusal) {
	endpoint, reason := at.name, cmp.Or(r.Reason, notAllowed)
	at.inc(func(m *serviceMetrics) *obs.Metric { return m.refused }, reason)
	s.log.Warn("mail refused", "endpoint", endpoint, "errorCode", r.Code, "reason", reason)
	s.log.Debug("mail refused", "endpoint", endpoint, "errorCode", r.Code, "reason", reason,
		"from", r.From, "mailMessageId", r.MessageID)
}

// intakeAnswered counts the files of an endpoint the api did not take for a reason that is not the
// files', such as the connectors' token expired: they wait at their source until a person fixes it,
// offered at each poll, and the count has an alert (#648). A count and a time, not a state: another
// replica may be the one that records the file in the end, and the alert must end all the same.
func (s *Service) intakeAnswered(f intake.File, err error) {
	if s.metrics == nil {
		return
	}
	var refused *intake.StatusError
	switch {
	case !errors.As(err, &refused):
	case refused.TurnedOff():
		// As an administrator wants: counted apart, without an alert.
		s.metrics.intakeTurnedOff.Inc(f.EndpointID, f.Environment)
	case refused.RefusesTheCaller():
		s.metrics.intakeRefusals.Inc(f.EndpointID, f.Environment)
		s.metrics.lastRefusal.Set(float64(s.clock().Unix()), f.EndpointID, f.Environment)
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
			s.metrics.intakeTurnedOff.Add(0, e.Name, cfg.EndpointEnvironment(e))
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

// refusedPause is how long an endpoint that refused its poller for good, such as its login, is left
// alone: often enough for what the partner fixes, or what passes by itself (the directory of its
// accounts down), and too seldom to lock an account.
const refusedPause = time.Hour

// turnedOff reports whether all that err holds is the api's refusal of what an administrator turned
// off: the poll that ends with it went as it should, for as long as they want.
func turnedOff(err error) bool {
	switch e := err.(type) { // each branch of a joined error is looked at: errors.As stops at the first
	case *intake.StatusError:
		return e.TurnedOff()
	case interface{ Unwrap() []error }:
		return !slices.ContainsFunc(e.Unwrap(), func(one error) bool { return !turnedOff(one) })
	case interface{ Unwrap() error }:
		return turnedOff(e.Unwrap())
	}
	return false
}

// every runs scan, which takes the lease key and rests, every interval until ctx is done: once an
// interval for all the replicas (lease.Every). A turn that is another replica's is silent, and no
// error stops it, nor a panic: stopped logs and counts it.
func (s *Service) every(ctx context.Context, leases lease.Leaser, key, owner string, interval time.Duration,
	stopped func(context.Context, error), scan func(context.Context) ([]dropfolder.Received, error)) {
	_ = lease.Every(ctx, leases, key, owner, interval, func(ctx context.Context) (time.Duration, error) {
		err := func() (err error) {
			defer obs.Recovered(&err)
			_, err = scan(ctx)
			return err
		}()
		if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			stopped(ctx, err)
		}
		// The interval, or the wait the intake asked for (Retry-After), whichever is longer.
		return retry.Wait(err, interval), retry.NotPermanent(err)
	})
}

// open reads an archived file as it comes: a delivery never holds it whole.
func (s *Service) open(ctx context.Context, ref string) (io.ReadCloser, error) {
	return deliveries{s.archive}.Get(ctx, archive.Ref(ref))
}

// deliveries is the archive as the deliveries read it: an error that reading again would not change
// (a file the archive does not have, one that no longer hashes to its reference) is permanent, and
// one of the archive itself is not.
type deliveries struct{ archive.Archive }

func (d deliveries) Get(ctx context.Context, ref archive.Ref) (io.ReadCloser, error) {
	r, err := d.Archive.Get(ctx, ref)
	if err != nil {
		return nil, lasting(err)
	}
	return lastingErrors{r}, nil
}

type lastingErrors struct{ io.ReadCloser }

func (l lastingErrors) Read(p []byte) (int, error) {
	n, err := l.ReadCloser.Read(p)
	return n, lasting(err)
}

// lasting marks an error of the archive as permanent when it is about the file.
func lasting(err error) error {
	if errors.Is(err, archive.ErrNotFound) || errors.Is(err, archive.ErrCorrupted) || errors.Is(err, archive.ErrInvalidRef) {
		return retry.Permanent(err)
	}
	return err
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
	r, err := s.open(ctx, d.Ref)
	if err != nil {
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
	overAS2 := false
	if !ok && s.as2 != nil {
		// The AS2 endpoints come from the database, and change while the service runs.
		if send, ok = s.as2.sender(string(env.Environment), d.Endpoint, job.ID); !ok && s.as2.mayAppear(job.EnqueuedAt) {
			return retry.After(fmt.Errorf("%w: %q may be an endpoint just added", jobs.ErrBusy, d.Endpoint), jobs.DefaultBusyDelay)
		}
		overAS2 = ok
	}
	if !ok && !s.servesNow(string(env.Environment)) && s.foreignDelay > 0 &&
		!job.EnqueuedAt.IsZero() && s.elsewhere.mayCome(string(env.Environment), job.EnqueuedAt, s.foreignWait) {
		// No destination of that environment here: the job is for another deployment, which
		// serves it (one per environment, sharing the queue). Given back, its attempt not
		// counted; it fails here once no deployment that takes them was there for foreignWait (#872),
		// or at once when the queue gives no time of sending.
		return retry.After(fmt.Errorf("%w: no destination of %s here", jobs.ErrBusy, env.Environment),
			giveBackDelay(s.foreignDelay, time.Since(job.EnqueuedAt)))
	}
	if !ok {
		for _, other := range environments {
			if _, elsewhere := s.senders[senderKey(other, d.Endpoint)]; elsewhere || s.as2.has(other, d.Endpoint) {
				return retry.Permanent(fmt.Errorf("%w: %q is not an endpoint of %s", errWrongEnvironment, d.Endpoint, env.Environment))
			}
		}
		return retry.Permanent(fmt.Errorf("%w: %q", errUnknownEndpoint, d.Endpoint))
	}
	release, fullFor, ok := s.slot(senderKey(string(env.Environment), d.Endpoint))
	if !ok {
		busy := fmt.Errorf("endpoint %s has all the deliveries it may take at once", d.Endpoint)
		if fullFor > MaxBusyWait {
			// No slot freed for that long: the endpoint is stuck. The job now fails as any other for
			// what may pass: tried again for retryFor, then dead-lettered.
			return busy
		}
		// The job waits, its attempt not counted, and the worker goes to another endpoint's job:
		// longer the longer the endpoint has been full.
		return retry.After(fmt.Errorf("%w: %w", jobs.ErrBusy, busy), giveBackDelay(jobs.DefaultBusyDelay, fullFor))
	}
	defer release()
	if s.shadow != "" {
		// Every delivery passes here, whatever registered its destination: in shadow mode, nothing
		// else is called, so that no endpoint is down.
		send = func(ctx context.Context, d Delivery) error { return s.writeShadow(ctx, string(env.Environment), d) }
	} else if overAS2 {
		// The gateway is what tries a partner that is down, and never holds this worker. A delivery that
		// waited for the partner would not learn what the gateway did of it, and could end as not
		// delivered with its receipt there.
	} else if try, err := s.waitsFor(job, string(env.Environment), d.Endpoint); err != nil {
		return err
	} else if try != nil {
		defer s.outages.tried(try)
		ctx = retry.Once(ctx) // one connection, as the others wait for what it says
	}
	counted := s.endpoint(string(env.Environment), d.Endpoint)
	if err := send(ctx, d); err != nil {
		// The AS2 gateway has the message, and the job waits for what it says: nothing failed.
		if errors.Is(err, jobs.ErrBusy) {
			return err
		}
		counted.inc(func(m *serviceMetrics) *obs.Metric { return m.deliveryErrors })
		if overAS2 {
			err = spaced(err, s.clock().Sub(job.EnqueuedAt))
		} else {
			s.outcome(ctx, string(env.Environment), d.Endpoint, job.ID, err)
		}
		s.refused(string(env.Environment), d.Endpoint, err)
		return err
	}
	s.outcome(ctx, string(env.Environment), d.Endpoint, job.ID, nil)
	counted.inc(func(m *serviceMetrics) *obs.Metric { return m.delivered })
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
		err := obs.Caught(func() error { return s.checker.CheckEndpoint(ctx, environment, endpoint) })
		if err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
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

// busyGroups are the endpoints whose deliveries stay in the queue for now: those with as many
// running as they may have at once (the worker names the group of a delivery as senderKey does).
// One that has freed no slot for MaxBusyWait is stuck: its deliveries are taken again, to fail as
// any other, so that a person sees it. A job still counts as running for a moment after it freed
// its slot: the time an endpoint has been full is counted by its slots only.
func (s *Service) busyGroups(running map[string]int) []string {
	s.slotsMu.Lock()
	defer s.slotsMu.Unlock()
	var busy []string
	for group, n := range running {
		most := cmp.Or(s.perEndpoint, DefaultPerEndpoint)
		if _, endpoint := s.senders[group]; !endpoint || n < most {
			continue
		}
		if s.busy[group] < most {
			busy = append(busy, group)
			continue
		}
		now := s.clock()
		since, full := s.fullSince[group]
		if !full {
			s.fullSince[group], since = now, now
		}
		if now.Sub(since) <= MaxBusyWait {
			busy = append(busy, group)
		}
	}
	return busy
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
	if s.shadow != "" {
		s.log.Warn("shadow mode: every delivery goes to the shadow folder, and none to its endpoint", "folder", s.shadow)
	}
	s.log.Info("connectors running", "pollers", len(s.pollers), "destinations", len(s.senders), "queue", s.queueNm,
		"environments", environments)
	<-ctx.Done()
	if s.consumer != nil {
		report := s.consumer.Stop(grace)
		s.log.Info("jobs stopped", "finished", report.Finished, "released", report.Released,
			"completing", report.Completing, "left", report.Left)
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
		statsCtx, cancel := context.WithTimeout(ctx, every) // a database that stops answering
		st, err := s.queue.Stats(statsCtx, s.queueNm)
		cancel()
		if err == nil {
			s.metrics.depth.Set(float64(st.Depth), s.queueNm)
			s.metrics.oldest.Set(float64(st.OldestAgeSeconds), s.queueNm)
		} else if ctx.Err() == nil {
			obs.LogWarn(ctx, s.log, "could not read the queue", err, "queue", s.queueNm)
		}
		s.outages.forget(s.clock())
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

// addSweeper adds the sweeper of the SFTP gateway to the pollers (#421).
func (s *Service) addSweeper(environment string, g *SFTPGatewayConfig, sw *SweepConfig, in sftpgateway.SweepIntake, getenv func(string) string, leaser lease.Leaser, owner string) error {
	key, err := sw.APIKey.Resolve(getenv)
	if err != nil {
		return fmt.Errorf("sftpGateway.sweep: %w", err)
	}
	key = bytes.TrimSpace(key) // a key read from a file usually ends with a new line
	sweeper := &sftpgateway.Sweeper{
		// SFTPGo is on the private network, like the api: not a partner's destination.
		API:     &sftpgateway.API{URL: sw.URL, Key: key, Account: sw.Account, Client: sftpgateway.NewClient()},
		Users:   sweepUsers(g),
		After:   time.Duration(sw.After),
		Intake:  in,
		Archive: s.archive,
		Log:     s.log.With("component", "sftp-gateway-sweep"),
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
	s.metrics.gateway(interval, s.clock())
	leaseKey := sweepLease(environment, sw)
	told := func(report sftpgateway.SweepReport, err error) {
		s.metrics.sweep(report, sweeper.Folders(), err, len(sweeper.Users), s.clock())
		s.metrics.wait(sweeper.Backlog())
	}
	sweep := func(ctx context.Context) ([]dropfolder.Received, error) {
		err := lease.Hold(ctx, leaser, leaseKey, owner, ttl, func(ctx context.Context, h *lease.Held) error {
			defer h.Rest(interval)
			for {
				began := time.Now()
				report, err := sweeper.Sweep(ctx)
				told(report, err)
				// After an outage, the files that wait are more than one sweep takes: the next one starts at
				// once, as long as each takes some. It is about the users that have them, until the interval
				// is over and every user is looked at again.
				for report.More && ctx.Err() == nil && time.Since(began) < interval {
					var more error
					report, more = sweeper.Continue(ctx)
					err = errors.Join(err, more)
					told(report, err)
				}
				if !report.More || ctx.Err() != nil {
					return err
				}
				if err != nil {
					s.metrics.sweepFailed()
					obs.LogError(ctx, s.log, "scan failed", err, "endpoint", "sftp-gateway")
				}
			}
		})
		if errors.Is(err, lease.ErrHeld) {
			s.metrics.sweptElsewhere()
		}
		return nil, err
	}
	s.pollers = append(s.pollers, func(ctx context.Context) {
		s.every(ctx, leaser, leaseKey, owner, interval, func(ctx context.Context, err error) {
			log := obs.LogWarn
			if !turnedOff(err) {
				s.metrics.sweepFailed()
				log = obs.LogError
			}
			log(ctx, s.log, "scan failed", err, "endpoint", "sftp-gateway")
		}, sweep)
	})
	return nil
}

// HookPath is where SFTPGo's upload action posts (infra/sftpgo/upload-rule.json).
const HookPath = "/hooks/sftpgo/upload"

// Checks are the dependencies /readyz looks at: the database, when the configuration has one.
func (s *Service) Checks() map[string]func(context.Context) error {
	if s == nil || s.ping == nil {
		return nil
	}
	return map[string]func(context.Context) error{"database": s.ping}
}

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
