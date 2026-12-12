package service

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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
	archive  archive.Archive
	closers  []func()
	now      func() time.Time
	metrics  *serviceMetrics
	hook     http.Handler // SFTPGo's upload action, when configured
	// serves are the environments of the destinations here: a job of another environment is
	// left to the deployment that serves it (#437), for foreignWait at most, coming back after
	// foreignDelay to twice that.
	serves       map[string]bool
	foreignWait  time.Duration
	foreignDelay time.Duration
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
// configuration and the keyring of LIBREDI_MASTER_KEYS. It returns nil, with no error, when
// the configuration has no database or no stored secret and the keyring is not set; a keyring
// that is set but bad is an error, and so is a stored secret without a keyring. The close
// function releases the connections.
func NewSecretStore(ctx context.Context, cfg *Config, getenv func(string) string) (*sealedstore.Store, func(), error) {
	needed := cfg.HasStoredSecrets()
	value := getenv("LIBREDI_MASTER_KEYS")
	if cfg.Database.IsZero() || (!needed && strings.TrimSpace(value) == "") {
		return nil, func() {}, nil
	}
	ring, err := secret.ParseKeyring(value)
	if err != nil {
		return nil, nil, err
	}
	dsn, err := cfg.Database.Resolve(getenv)
	if err != nil {
		return nil, nil, err
	}
	pool, err := pgxpool.New(ctx, string(dsn))
	if err != nil {
		return nil, nil, fmt.Errorf("database: %w", err)
	}
	return &sealedstore.Store{DB: pool, Keyring: ring}, pool.Close, nil
}

// openStored opens the stored secrets of e, in place. A failure names the endpoint, the field
// and the code, never a value.
func openStored(ctx context.Context, e *Endpoint, opener SecretOpener) error {
	fields := secret.StoredFields(e)
	if len(fields) == 0 {
		return nil
	}
	if opener == nil {
		return errors.New("stored secrets need a database and LIBREDI_MASTER_KEYS")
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
	received, delivered, pollErrors, depth, oldest, certDays, swept *obs.Metric
}

func newServiceMetrics(r *obs.Registry) *serviceMetrics {
	if r == nil {
		return nil
	}
	// The endpoint label is the name from the configuration, a bounded set.
	return &serviceMetrics{
		received:   r.Counter("libredi_connector_files_received_total", "Files received from an endpoint and recorded by the intake", "endpoint"),
		delivered:  r.Counter("libredi_connector_files_delivered_total", "Files delivered to an endpoint", "endpoint"),
		pollErrors: r.Counter("libredi_connector_poll_errors_total", "Polls or scans of an endpoint that failed", "endpoint"),
		depth:      r.Gauge("libredi_queue_depth", "Messages waiting in a queue", "queue"),
		oldest:     r.Gauge("libredi_queue_oldest_message_age_seconds", "Age of the oldest message waiting in a queue", "queue"),
		certDays:   r.Gauge("libredi_connector_certificate_days_left", "Days before the TLS certificate of an endpoint expires", "endpoint", "environment"),
		swept:      r.Counter("libredi_sftp_gateway_swept_total", "Files a failed hook call left in an in folder of the SFTP gateway, by what the sweeper did", "outcome"),
	}
}

func (m *serviceMetrics) inc(c func(*serviceMetrics) *obs.Metric, label string) {
	if m != nil {
		c(m).Inc(label)
	}
}

// New builds the service: it reads every secret and checks every endpoint now, so a
// configuration mistake stops the start-up instead of failing hours later.
func New(ctx context.Context, cfg *Config, getenv func(string) string, log *slog.Logger, opt Options) (*Service, error) {
	s := &Service{log: log, senders: map[string]sender{}, archive: &archive.Filesystem{Root: cfg.ArchiveDir}, now: time.Now,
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
		leaser = &lease.Postgres{Config: pgcfg}
		if queue == nil && cfg.Deliver != nil {
			pool, err := pgxpool.New(ctx, string(dsn))
			if err != nil {
				return nil, fmt.Errorf("database: %w", err)
			}
			s.closers = append(s.closers, pool.Close)
			queue = &jobs.Postgres{Pool: pool}
		}
	} else {
		log.Warn("no database: leases hold within this replica only; run a single replica")
	}

	var in *intake.Client
	if cfg.Intake != nil {
		var err error
		if in, err = newIntake(cfg.Intake, getenv); err != nil {
			return nil, err
		}
	}

	if g := cfg.SFTPGateway; g != nil && in != nil {
		password, err := g.Password.Resolve(getenv)
		if err != nil {
			return nil, fmt.Errorf("sftpGateway: %w", err)
		}
		gatewayIntake := &sftpgateway.APIIntake{Client: in, Partners: g.Partners, Environment: cfg.GatewayEnvironment}
		s.hook = &sftpgateway.Hook{
			Intake:   gatewayIntake,
			Archive:  s.archive,
			Username: g.Username,
			Password: password,
		}
		if sw := g.Sweep; sw != nil {
			if err := s.addSweeper(g, sw, gatewayIntake, getenv, leaser, owner); err != nil {
				return nil, err
			}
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
				checker.Expiry = s.metrics.certDays
			}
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

// senderKey names a destination: its environment and its name (#437).
func senderKey(environment, name string) string { return environment + "/" + name }

func (s *Service) addEndpoint(e Endpoint, env string, getenv func(string) string, in *intake.Client, leaser lease.Leaser, owner string) error {
	received := func(ctx context.Context, remoteName string, ref archive.Ref, size int64) error {
		// A file found on a partner's server starts a trace, which the intake continues.
		trace := obs.NewTrace()
		log := s.log.With(obs.WorkFields(trace, "", "")...).With("endpoint", e.Name)
		if err := receive(obs.WithTrace(ctx, trace), in, env, e.Name, e.Partner, remoteName, ref, size); err != nil {
			obs.LogWarn(ctx, log, "the intake did not record the file: it stays for the next poll", err)
			return err
		}
		s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.received }, e.Name)
		log.Info("file received", "size", size)
		log.Debug("file received", "remoteName", remoteName, "archiveSha256", string(ref))
		return nil
	}
	onError := func(err error) {
		s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.pollErrors }, e.Name)
		obs.LogError(context.Background(), s.log, "poll failed", err, "endpoint", e.Name)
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
				Archive: s.archive, Leases: leaser, Owner: owner,
				Deliver: func(ctx context.Context, r remote.Received) error {
					return received(ctx, r.RemotePath, r.Ref, r.Size)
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
			w := &dropfolder.Watcher{Config: folder, Archive: s.archive, Leases: leaser, Owner: owner,
				Deliver: func(ctx context.Context, r dropfolder.Received) error {
					return received(ctx, filepath.Join(r.Dir, r.Name), r.Ref, r.Size)
				}}
			s.pollers = append(s.pollers, func(ctx context.Context) { s.every(ctx, time.Duration(p.Interval), e.Name, w.Scan) })
		} else {
			s.senders[senderKey(env, e.Name)] = func(ctx context.Context, d Delivery) error { return s.writeFolder(ctx, folder, d) }
		}
	case KindIMAP:
		p, err := email.NewPoller(senderKey(env, e.Name), *e.IMAP, getenv)
		if err != nil {
			return err
		}
		p.Archive, p.Leases, p.Owner = s.archive, leaser, owner
		p.Deliver = func(ctx context.Context, r email.Received) error { return received(ctx, r.Filename, r.Ref, r.Size) }
		p.Rejected = func(from, id string) {
			s.log.Warn("mail refused: sender not allowed", "endpoint", e.Name)
			s.log.Debug("mail refused: sender not allowed", "endpoint", e.Name, "from", from, "mailMessageId", id)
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
			body, err := s.read(ctx, d.Ref)
			if err != nil {
				return err
			}
			contentType := d.ContentType
			if contentType == "" {
				contentType = "application/octet-stream"
			}
			_, err = snd.Send(ctx, deliveryKey(d), contentType, body)
			return err
		}
	}
	return nil
}

// every runs scan every interval until ctx is done; a lease held elsewhere is silent.
func (s *Service) every(ctx context.Context, interval time.Duration, name string, scan func(context.Context) ([]dropfolder.Received, error)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if _, err := scan(ctx); err != nil && !errors.Is(err, lease.ErrHeld) && ctx.Err() == nil {
			s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.pollErrors }, name)
			obs.LogError(ctx, s.log, "scan failed", err, "endpoint", name)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) read(ctx context.Context, ref string) ([]byte, error) {
	r, err := s.archive.Get(ctx, archive.Ref(ref))
	if err != nil {
		if errors.Is(err, archive.ErrNotFound) {
			return nil, retry.Permanent(err)
		}
		return nil, err
	}
	defer func() { _ = r.Close() }()
	return io.ReadAll(r)
}

// mail is the mail that delivers d through an smtp endpoint. The subject is the
// endpoint's, or else comes from the file name. With the inline-text body, the file is
// the body of the mail (an alert, whose text the worker archived under the subject's
// name); a file that is not text is refused, without a retry.
func (s *Service) mail(ctx context.Context, e SMTPEndpoint, d Delivery) (email.Mail, error) {
	m := email.Mail{To: e.To, Subject: e.Subject, MessageID: deliveryKey(d) + "@connectors.libredi"}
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
	body, err := s.read(ctx, d.Ref)
	if err != nil {
		return err
	}
	err = dropfolder.Write(ctx, folder, d.FileName, bytes.NewReader(body))
	if !errors.Is(err, dropfolder.ErrExists) {
		return err
	}
	existing, readErr := os.ReadFile(filepath.Join(folder.Dir, d.FileName))
	if sum := sha256.Sum256(existing); readErr == nil && hex.EncodeToString(sum[:]) == d.Ref {
		return dropfolder.WriteMarker(ctx, folder, d.FileName)
	}
	return retry.Permanent(err) // another file under that name: a person must look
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
	if dropfolder.CheckName(d.FileName) != nil || !archive.Ref(d.Ref).Valid() {
		return env, d, fmt.Errorf("%w: payload fields", errInvalidJob)
	}
	return env, d, nil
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
			s.foreignDelay+rand.N(s.foreignDelay))
	}
	if !ok {
		for _, other := range []string{"test", "production"} {
			if _, elsewhere := s.senders[senderKey(other, d.Endpoint)]; elsewhere {
				return retry.Permanent(fmt.Errorf("%w: %q is not an endpoint of %s", errWrongEnvironment, d.Endpoint, env.Environment))
			}
		}
		return retry.Permanent(fmt.Errorf("%w: %q", errUnknownEndpoint, d.Endpoint))
	}
	if err := send(ctx, d); err != nil {
		return err
	}
	s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.delivered }, d.Endpoint)
	obs.Logger(ctx, s.log).Info("delivered", "endpoint", d.Endpoint, "deliveryId", job.ID, "attempt", job.Attempt)
	return nil
}

// Run starts the pollers and the job consumer and blocks until ctx is done. Then it
// stops taking jobs, gives the running ones up to grace to finish, gives the others back,
// and waits for the pollers to return.
func (s *Service) Run(ctx context.Context, grace time.Duration) {
	var wg sync.WaitGroup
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

// sweepLease is the lease the sweeper of the SFTP gateway runs under: one replica sweeps.
const sweepLease = "sftp-gateway-sweep"

// addSweeper adds the sweeper of the SFTP gateway to the pollers (#421).
func (s *Service) addSweeper(g *SFTPGatewayConfig, sw *SweepConfig, in sftpgateway.Intake, getenv func(string) string, leaser lease.Leaser, owner string) error {
	key, err := sw.APIKey.Resolve(getenv)
	if err != nil {
		return fmt.Errorf("sftpGateway.sweep: %w", err)
	}
	key = bytes.TrimSpace(key) // a key read from a file usually ends with a new line
	client := &http.Client{
		Timeout: 2 * time.Minute,
		// The key is a header of every request: a redirect must not carry it elsewhere.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	sweeper := &sftpgateway.Sweeper{
		// SFTPGo is on the private network, like the api: not a partner's destination.
		API:     &sftpgateway.API{URL: sw.URL, Key: key, Client: client},
		Users:   sweepUsers(g),
		After:   time.Duration(sw.After),
		Intake:  in,
		Archive: s.archive,
		Log:     s.log.With("component", "sftp-gateway-sweep"),
	}
	interval := time.Duration(sw.Interval)
	if interval <= 0 {
		interval = 5 * time.Minute
	}
	ttl := max(2*interval, time.Minute)
	sweep := func(ctx context.Context) ([]dropfolder.Received, error) {
		return nil, lease.Hold(ctx, leaser, sweepLease, owner, ttl, func(ctx context.Context, _ *lease.Held) error {
			report, err := sweeper.Sweep(ctx)
			for outcome, n := range map[string]int{"recorded": report.Recorded, "rejected": report.Rejected, "failed": report.Failed} {
				for range n {
					s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.swept }, outcome)
				}
			}
			return err
		})
	}
	s.pollers = append(s.pollers, func(ctx context.Context) { s.every(ctx, interval, "sftp-gateway", sweep) })
	return nil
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
