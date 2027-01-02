// Package service assembles the connectors service from its configuration: the pollers
// that bring files in, the consumer of transport.deliver jobs that sends files out, and
// the leases that let N replicas share the work.
package service

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// Duration is a time.Duration written as in Go ("30s", "5m") in the configuration file.
type Duration time.Duration

// UnmarshalJSON implements json.Unmarshaler.
func (d *Duration) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("duration must be a string such as \"30s\": %w", err)
	}
	v, err := time.ParseDuration(s)
	if err != nil {
		return err
	}
	*d = Duration(v)
	return nil
}

// Config is the file CONNECTORS_CONFIG names. Secrets are never in it: they are
// secret.Ref values, read from environment variables or mounted files.
type Config struct {
	// ReplicaID names this replica in leases; the host name when empty.
	ReplicaID string `json:"replicaId,omitempty"`
	// Database is the PostgreSQL URL (with pgmq), for leases shared by replicas and the
	// transport.deliver queue. Without it, leases hold within this process only and no
	// job is taken: fine for one replica that only polls.
	Database secret.Ref `json:"database,omitzero"`
	// ArchiveDir is the shared archive volume (the layout of @libredi/archive).
	ArchiveDir string `json:"archiveDir"`
	// Intake is where received files go: the api's message intake.
	Intake *IntakeConfig `json:"intake,omitempty"`
	// Deliver configures the consumer of transport.deliver jobs; it needs Database.
	Deliver *DeliverConfig `json:"deliver,omitempty"`
	// Polling bounds the polls of the source endpoints.
	Polling *PollingConfig `json:"polling,omitempty"`
	// CertificateCheck sets the checks of TLS certificates and SSH host keys.
	CertificateCheck *CertCheckConfig `json:"certificateCheck,omitempty"`
	Endpoints        []Endpoint       `json:"endpoints"`
	// SFTPGateway serves the hook of SFTPGo's upload action at /hooks/sftpgo/upload
	// (docs/sftp-gateway.md); it needs Intake.
	SFTPGateway *SFTPGatewayConfig `json:"sftpGateway,omitempty"`
	// Egress opens exceptions to the destination guard (internal/egress): connections to
	// endpoints never reach loopback, private, link-local, metadata or reserved addresses
	// unless a CIDR, an address or a host name of Allow covers them.
	Egress *EgressConfig `json:"egress,omitempty"`
	// Shadow says that this configuration runs in shadow mode only (shadow.go). The mode itself is
	// turned on by ShadowVariable, and the service starts only when both say the same: an
	// installation that loses one of them, at an upgrade or a change by hand, stops instead of
	// sending what it holds.
	Shadow bool `json:"shadow,omitempty"`
	// ConnectionTest sets what POST /v1/endpoints/test may read on this host.
	ConnectionTest *ConnectionTestConfig `json:"connectionTest,omitempty"`
}

// ConnectionTestConfig lists the folders a connection test may read files from (the
// secrets, CA bundles and known hosts files its request names) and test as drop
// folders. Without it, only /run/secrets.
type ConnectionTestConfig struct {
	AllowedDirs []string `json:"allowedDirs,omitempty"`
	// AllowedEnvPrefixes lets a test read environment variables with these prefixes, for
	// an endpoint not configured yet; those the endpoints use are always allowed.
	AllowedEnvPrefixes []string `json:"allowedEnvPrefixes,omitempty"`
}

// EndpointEnvs lists the environment variables the endpoints' secrets name.
func (c *Config) EndpointEnvs() []string { return secret.EnvNames(c.Endpoints) }

// EgressConfig lists the internal destinations endpoints may reach, such as an ERP on
// the private network: CIDRs ("10.20.0.0/16"), addresses or host names ("erp.internal").
type EgressConfig struct {
	Allow []string `json:"allow"`
}

// EgressPolicy is the destination guard for the endpoints of this configuration.
func (c *Config) EgressPolicy() (egress.Policy, error) {
	if c.Egress == nil {
		return egress.Policy{}, nil
	}
	return egress.ParseAllow(c.Egress.Allow)
}

// SFTPGatewayConfig holds the HTTP basic credentials SFTPGo's upload action sends, and
// for each SFTPGo user the api endpoint, the partner and the environment of its uploads.
type SFTPGatewayConfig struct {
	Username string     `json:"username"`
	Password secret.Ref `json:"password"`
	// Endpoints gives the api endpoint each SFTPGo user's uploads are recorded through (#546).
	// The api takes the direction and the partner from that endpoint: one of a partner makes
	// inbound files of that partner, one of the ERP (no partner) outbound files. So each
	// partner, and the ERP, has an SFTPGo user of its own, and an endpoint of its own in the api,
	// in each environment it uses. Once it names a user, the users it does not name are refused;
	// without it, every user goes through `sftp-gateway`.
	Endpoints map[string]string `json:"endpoints,omitempty"`
	Partners  map[string]string `json:"partners,omitempty"` // SFTPGo user -> partner id
	// Environments gives the environment of an SFTPGo user's uploads, test or production
	// (#437); a user absent from it uploads to intake.environment.
	Environments map[string]string `json:"environments,omitempty"`
	// Sweep sends again the files a failed hook call left in the users' in folders (#421).
	Sweep *SweepConfig `json:"sweep,omitempty"`
}

// sweepUsers are the users whose in folder the sweeper looks at: those of the partners and of
// the endpoints, and the others Sweep names, once each, sorted.
func sweepUsers(g *SFTPGatewayConfig) []string {
	users := make([]string, 0, len(g.Partners)+len(g.Endpoints))
	for _, m := range []map[string]string{g.Partners, g.Endpoints} {
		for user := range m {
			users = append(users, user)
		}
	}
	if g.Sweep != nil {
		users = append(users, g.Sweep.Users...)
	}
	slices.Sort(users)
	return slices.Compact(users)
}

// SweepConfig sets the sweeper of the SFTP gateway (internal/sftpgateway.Sweeper).
type SweepConfig struct {
	// URL is SFTPGo's REST API on the private network, such as http://sftp-gateway:8080.
	URL string `json:"url"`
	// APIKey is an SFTPGo API key of the user scope: of Account, when it is set; otherwise bound to
	// no user, and each user it acts as needs "allow_api_key_auth" (docs/sftp-gateway.md).
	APIKey secret.Ref `json:"apiKey"`
	// Account is the sweeper's own SFTPGo user, whose home folder holds those of the users, each
	// under the user's name (scripts/sftp-gateway.sh makes it). Without it, the sweeper acts as each
	// user, and what limits a partner (its addresses, its sessions) limits the sweeper too (#660).
	Account string `json:"account,omitempty"`
	// Users whose in folder is swept besides those of partners (an ERP's user, for example).
	Users    []string `json:"users,omitempty"`
	After    Duration `json:"after,omitempty"`    // a file in /in this old is sent again; 10m
	Interval Duration `json:"interval,omitempty"` // how often; 1m
}

// IntakeConfig points at the api's POST /messages.
type IntakeConfig struct {
	URL         string     `json:"url"`
	Token       secret.Ref `json:"token"`
	Environment string     `json:"environment"`
}

// PollingConfig bounds the polls of the partners' servers and mailboxes.
type PollingConfig struct {
	// Concurrency is how many of them a replica polls at once, DefaultPollConcurrency when zero:
	// each holds a connection and its buffers. The next endpoint due waits for a place.
	Concurrency int `json:"concurrency,omitempty"`
}

// DefaultPollConcurrency is how many partners' servers and mailboxes a replica polls at once.
const DefaultPollConcurrency = 32

// maxPollConcurrency keeps a replica within the memory of its container.
const maxPollConcurrency = 256

// DeliverConfig configures the consumer of the transport.deliver queue.
type DeliverConfig struct {
	Queue       string `json:"queue,omitempty"` // connectors_deliver when empty
	Concurrency int    `json:"concurrency,omitempty"`
	// PerEndpoint bounds the deliveries to one endpoint at once, DefaultPerEndpoint when zero:
	// a slow or silent partner server holds that many workers at most, never all of them. A
	// job beyond waits, without its attempts running out.
	PerEndpoint int `json:"perEndpoint,omitempty"`
	// ForeignWait is how long a job of an environment with no destination here is given back once
	// no deployment that serves it is there, before it fails here; DefaultForeignWait when zero.
	// Longer than that deployment may be stopped (an upgrade, an outage).
	ForeignWait Duration `json:"foreignWait,omitempty"`
	// RetryFor is how long a delivery that fails for what may pass, such as the partner's server
	// down, is tried again, from when its job was sent; DefaultRetryFor when zero.
	RetryFor Duration `json:"retryFor,omitempty"`
}

// maxRetryFor is the longest RetryFor: a file that leaves a week late is a person's decision.
const maxRetryFor = Duration(7 * 24 * time.Hour)

// DefaultPerEndpoint is how many deliveries go to one endpoint at once, per replica.
const DefaultPerEndpoint = 2

// MaxBusyWait is how long an endpoint may have all its delivery slots taken, none of them freed,
// before it is taken as stuck. Until then, a delivery waiting for a slot is given back without
// its attempts counted; after, it fails as any other, and ends dead-lettered.
const MaxBusyWait = 30 * time.Minute

// Endpoint kinds.
const (
	KindSFTP    = "sftp"
	KindFTP     = "ftp"
	KindFolder  = "folder"
	KindIMAP    = "imap"
	KindSMTP    = "smtp"
	KindWebhook = "webhook"
)

// Endpoint is one place files come from or go to. Kind says which of the transport
// sections is set. Poll makes it a source (sftp, ftp, folder, imap); Push makes an sftp
// or ftp endpoint a destination; folder, smtp and webhook endpoints are destinations too.
type Endpoint struct {
	// ID is the endpoint's id in the api. Needed by the endpoints whose secrets are
	// stored sealed in the database ({"stored": "<field>"}): it names whose secrets they are.
	ID   string `json:"id,omitempty"`
	Name string `json:"name"`
	Kind string `json:"kind"`
	// Environment is the environment the endpoint serves, test or production (#437): a
	// delivery job of an environment goes only through an endpoint of that environment, and
	// a file received at the endpoint is recorded in it. intake.environment when empty. Two
	// endpoints may share a name in two environments: a test flow and its production copy
	// name the same endpoint, and each reaches its own.
	Environment string `json:"environment,omitempty"`
	Partner     string `json:"partner,omitempty"` // partner id given to the intake
	// MaxFileBytes is the largest file the endpoint takes in, when it polls: a larger one is
	// left at its source, reported once, and never downloaded past the limit.
	// DefaultMaxFileBytes when zero, as the api's intake.
	MaxFileBytes int64              `json:"maxFileBytes,omitempty"`
	SFTP         *remote.SFTPConfig `json:"sftp,omitempty"`
	FTP          *remote.FTPConfig  `json:"ftp,omitempty"`
	Folder       *dropfolder.Config `json:"folder,omitempty"`
	IMAP         *email.IMAPConfig  `json:"imap,omitempty"`
	SMTP         *SMTPEndpoint      `json:"smtp,omitempty"`
	Webhook      *webhook.Config    `json:"webhook,omitempty"`
	Poll         *PollConfig        `json:"poll,omitempty"`
	Push         *PushConfig        `json:"push,omitempty"`
}

// PollConfig makes an endpoint a source.
type PollConfig struct {
	Interval Duration `json:"interval"`
	Dir      string   `json:"dir,omitempty"`     // remote directory (sftp, ftp)
	Pattern  string   `json:"pattern,omitempty"` // remote file names (sftp, ftp)
	MoveTo   string   `json:"moveTo,omitempty"`  // remote directory for delivered files (sftp, ftp)
	// QuarantineDir is the remote directory a file that keeps failing moves to (sftp, ftp);
	// left in place, and skipped, when empty. A drop folder uses its error folder (#275).
	QuarantineDir string `json:"quarantineDir,omitempty"`
	// MaxFailures is how many polls in a row a file may fail before it is set aside; 5 when zero.
	MaxFailures int `json:"maxFailures,omitempty"`
}

// source names the mailbox, or the folder of a server, that an endpoint polls; nothing for the others.
func (e *Endpoint) source() string {
	switch {
	case e.Poll == nil:
	case e.IMAP != nil:
		return "imap " + e.IMAP.Source()
	case e.SFTP != nil:
		return fmt.Sprintf("sftp %s:%d %q %q", strings.ToLower(e.SFTP.Host), cmp.Or(e.SFTP.Port, 22), e.SFTP.User, path.Clean(e.Poll.Dir))
	case e.FTP != nil:
		usual := 21
		if e.FTP.TLS == remote.FTPImplicitTLS {
			usual = 990
		}
		return fmt.Sprintf("ftp %s:%d %q %q", strings.ToLower(e.FTP.Host), cmp.Or(e.FTP.Port, usual), e.FTP.User, path.Clean(e.Poll.Dir))
	}
	return ""
}

// takesFilesOf says what two endpoints of one source would both take, or nothing when each has its own:
// the mail of other senders, or files of other names.
func (e *Endpoint) takesFilesOf(other *Endpoint) string {
	if e.IMAP != nil {
		if sender, both := e.IMAP.SharesSenders(*other.IMAP); both {
			return fmt.Sprintf("mailbox and take the mail of %s", sender)
		}
		return ""
	}
	all := func(pattern string) bool { return pattern == "" || pattern == "*" }
	if a, b := e.Poll.Pattern, other.Poll.Pattern; a == b || all(a) || all(b) {
		return "folder of the same server"
	}
	return ""
}

// otherSenders gives, for each endpoint that shares its mailbox, by senderKey, the allowed senders of the
// others.
func (c *Config) otherSenders() map[string][]string {
	mailboxes := map[string][]*Endpoint{}
	for i := range c.Endpoints {
		if e := &c.Endpoints[i]; e.IMAP != nil && e.Poll != nil {
			mailboxes[e.source()] = append(mailboxes[e.source()], e)
		}
	}
	others := map[string][]string{}
	for _, sharing := range mailboxes {
		for _, e := range sharing {
			for _, other := range sharing {
				if other != e {
					key := senderKey(c.EndpointEnvironment(*e), e.Name)
					others[key] = append(others[key], other.IMAP.AllowedSenders...)
				}
			}
		}
	}
	return others
}

// PushConfig makes an sftp or ftp endpoint a destination.
type PushConfig struct {
	Dir string `json:"dir"`
}

// SMTPEndpoint is an email destination: a server and the recipients.
type SMTPEndpoint struct {
	email.SMTPConfig
	To      []string `json:"to"`
	Subject string   `json:"subject,omitempty"`
	// Body is how the delivered file travels: BodyAttachment (the default, for EDI
	// files) or BodyInlineText, where the file is the text/plain body of the mail.
	Body string `json:"body,omitempty"`
}

// The ways an smtp endpoint sends the delivered file.
const (
	BodyAttachment = "attachment"
	BodyInlineText = "inline-text"
)

var (
	endpointName = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)
	endpointID   = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)
)

// HasStoredSecrets reports whether any endpoint has a secret stored sealed in the database.
func (c *Config) HasStoredSecrets() bool { return len(secret.StoredFields(c.Endpoints)) > 0 }

// Load reads and validates the file at path.
func Load(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c Config
	dec := json.NewDecoder(bytesReader(b))
	dec.DisallowUnknownFields() // a typo in a key must not silently drop a setting
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if err := c.Validate(); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &c, nil
}

// Validate checks the whole configuration, every endpoint included, without reading any
// secret, and reports every problem at once.
func (c *Config) Validate() error {
	var errs []error
	if c.ArchiveDir == "" {
		errs = append(errs, errors.New("archiveDir is required"))
	}
	if cc := c.CertificateCheck; cc != nil && !cc.Off {
		if cc.Interval != 0 && cc.Interval < Duration(time.Minute) {
			errs = append(errs, errors.New("certificateCheck.interval must be at least 1m"))
		}
		if cc.Environment != "" && cc.Environment != "test" && cc.Environment != "production" {
			errs = append(errs, errors.New("certificateCheck.environment must be test or production"))
		}
		if u, err := url.Parse(cc.ConsoleURL); cc.ConsoleURL != "" && (err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "") {
			errs = append(errs, errors.New("certificateCheck.consoleUrl must be an http or https URL"))
		}
	}
	if c.Deliver != nil && (c.Deliver.RetryFor < 0 || c.Deliver.RetryFor > maxRetryFor) {
		errs = append(errs, errors.New("deliver.retryFor must be between 0 and 168h"))
	}
	if c.Deliver != nil && c.Deliver.ForeignWait < 0 {
		errs = append(errs, errors.New("deliver.foreignWait must not be negative"))
	}
	if c.Deliver != nil && c.Database.IsZero() {
		errs = append(errs, errors.New("deliver needs database"))
	}
	if c.Deliver != nil && (c.Deliver.Concurrency < 0 || c.Deliver.Concurrency > maxDeliverConcurrency) {
		errs = append(errs, fmt.Errorf("deliver.concurrency must be from 1 to %d, or unset for the default", maxDeliverConcurrency))
	}
	if c.Deliver != nil && (c.Deliver.PerEndpoint < 0 || c.Deliver.PerEndpoint > maxDeliverConcurrency) {
		errs = append(errs, fmt.Errorf("deliver.perEndpoint must be from 1 to %d, or unset for the default", maxDeliverConcurrency))
	}
	if c.Polling != nil && (c.Polling.Concurrency < 0 || c.Polling.Concurrency > maxPollConcurrency) {
		errs = append(errs, fmt.Errorf("polling.concurrency must be from 1 to %d, or unset for the default", maxPollConcurrency))
	}
	if !c.Database.IsZero() {
		errs = append(errs, c.Database.Validate())
	}
	// A stored secret is the secret of one endpoint: the service's own secrets come from the
	// environment or a file, since they are what opens the stored ones.
	if c.Database.Stored != "" {
		errs = append(errs, errors.New("database: a stored secret is for endpoints only; use env or file"))
	}
	if g := c.SFTPGateway; g != nil {
		if c.Intake == nil {
			errs = append(errs, errors.New("sftpGateway needs intake"))
		}
		if g.Username == "" {
			errs = append(errs, errors.New("sftpGateway needs username"))
		}
		errs = append(errs, g.Password.Validate())
		if g.Password.Stored != "" {
			errs = append(errs, errors.New("sftpGateway.password: a stored secret is for endpoints only; use env or file"))
		}
		if sw := g.Sweep; sw != nil {
			if u, err := url.Parse(sw.URL); sw.URL == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				errs = append(errs, errors.New("sftpGateway.sweep.url must be an http or https URL"))
			}
			errs = append(errs, sw.APIKey.Validate())
			if sw.APIKey.Stored != "" {
				errs = append(errs, errors.New("sftpGateway.sweep.apiKey: a stored secret is for endpoints only; use env or file"))
			}
			if sw.After != 0 && sw.After < Duration(10*time.Second) {
				errs = append(errs, errors.New("sftpGateway.sweep.after must be at least 10s: the hook may still be running"))
			}
			if sw.Interval != 0 && sw.Interval < Duration(10*time.Second) {
				errs = append(errs, errors.New("sftpGateway.sweep.interval must be at least 10s"))
			}
			if strings.ContainsAny(sw.Account, "\x00\r\n/\\") {
				errs = append(errs, errors.New("sftpGateway.sweep.account: an SFTPGo user name has no slash or control character"))
			}
			for _, user := range sweepUsers(g) {
				switch {
				case sw.Account == "" && (user == "" || strings.ContainsAny(user, ".\x00\r\n/")):
					errs = append(errs, fmt.Errorf("sftpGateway.sweep: user %q: SFTPGo user names for the sweep have no dot, slash or control character", user))
				case sw.Account != "" && (user == "" || user == "." || user == ".." || strings.ContainsAny(user, "\x00\r\n/\\")):
					errs = append(errs, fmt.Errorf("sftpGateway.sweep: user %q: with an account, a user's name is the name of its home folder, without slash or control character", user))
				case user == sw.Account:
					errs = append(errs, fmt.Errorf("sftpGateway.sweep: user %q is the sweeper's own account: no partner uploads with it", user))
				}
			}
		}
	}
	if t := c.ConnectionTest; t != nil {
		for _, d := range t.AllowedDirs {
			if !filepath.IsAbs(d) {
				errs = append(errs, fmt.Errorf("connectionTest.allowedDirs: %q is not an absolute path", d))
			}
		}
		for _, p := range t.AllowedEnvPrefixes {
			if p == "" {
				errs = append(errs, errors.New("connectionTest.allowedEnvPrefixes: an empty prefix would allow every variable"))
			}
		}
	}
	if _, err := c.EgressPolicy(); err != nil {
		errs = append(errs, err)
	}
	if c.Intake != nil {
		if c.Intake.URL == "" || c.Intake.Environment == "" {
			errs = append(errs, errors.New("intake needs url and environment"))
		} else if !validEnvironment(c.Intake.Environment) {
			errs = append(errs, errors.New("intake.environment must be test or production"))
		}
		errs = append(errs, c.Intake.Token.Validate())
		if c.Intake.Token.Stored != "" {
			errs = append(errs, errors.New("intake.token: a stored secret is for endpoints only; use env or file"))
		}
	}
	if g := c.SFTPGateway; g != nil {
		for user, env := range g.Environments {
			if !validEnvironment(env) {
				errs = append(errs, fmt.Errorf("sftpGateway.environments: user %q: %q is not test or production", user, env))
			}
		}
		for user, name := range g.Endpoints {
			if user == "" || !endpointName.MatchString(name) {
				errs = append(errs, fmt.Errorf("sftpGateway.endpoints: user %q: %q is not an endpoint name", user, name))
			}
		}
	}
	sources := 0
	seen, ids := map[string]bool{}, map[string]bool{}
	polled := map[string]string{}      // drop folder -> the endpoint that polls it
	shared := map[string][]*Endpoint{} // mailbox or remote folder -> the endpoints that poll it
	for i := range c.Endpoints {
		e := &c.Endpoints[i]
		if err := e.validate(); err != nil {
			errs = append(errs, fmt.Errorf("endpoint %q: %w", e.Name, err))
		}
		env := c.EndpointEnvironment(*e)
		switch {
		case env == "":
			errs = append(errs, fmt.Errorf("endpoint %q: needs an environment, test or production (or intake.environment as the default)", e.Name))
		case !validEnvironment(env):
			errs = append(errs, fmt.Errorf("endpoint %q: environment %q is not test or production", e.Name, env))
		}
		if seen[env+"/"+e.Name] {
			errs = append(errs, fmt.Errorf("endpoint %q is defined twice in the environment %s", e.Name, env))
		}
		seen[env+"/"+e.Name] = true
		// One folder polled by two endpoints would record each file in whichever environment
		// scans it first.
		if e.Folder != nil && e.Poll != nil {
			dir := filepath.Clean(e.Folder.Dir)
			if other, ok := polled[dir]; ok {
				errs = append(errs, fmt.Errorf("endpoints %q and %q poll the same folder %s", other, e.Name, dir))
			}
			polled[dir] = e.Name
		}
		if source := e.source(); source != "" {
			for _, other := range shared[source] {
				if why := e.takesFilesOf(other); why != "" {
					errs = append(errs, fmt.Errorf("endpoints %q and %q poll the same %s: each file would go to whichever looks first", other.Name, e.Name, why))
				}
			}
			shared[source] = append(shared[source], e)
		}
		if e.ID != "" {
			if ids[e.ID] {
				errs = append(errs, fmt.Errorf("endpoint %q: id %s is used by another endpoint", e.Name, e.ID))
			}
			ids[e.ID] = true
		}
		if len(secret.StoredFields(e)) > 0 && c.Database.IsZero() {
			errs = append(errs, fmt.Errorf("endpoint %q: stored secrets need database", e.Name))
		}
		if e.Poll != nil {
			sources++
		}
	}
	if sources > 0 && c.Intake == nil {
		errs = append(errs, errors.New("endpoints that poll need intake: received files must go somewhere"))
	}
	return errors.Join(errs...)
}

// DefaultForeignWait is how long a delivery job of an environment no destination here serves is
// given back once the deployment that serves it is gone, before it fails here (deliver.foreignWait).
const DefaultForeignWait = 30 * time.Minute

// maxDeliverConcurrency bounds the deliveries a replica makes at once: each streams its file,
// but holds a connection, buffers and a file of the archive open.
const maxDeliverConcurrency = 16

// DefaultMaxFileBytes is the largest file an endpoint takes in without a maxFileBytes of its own:
// the default of the api's intake (LIBREDI_PARTNER_MAX_FILE_BYTES), 50 MiB.
const DefaultMaxFileBytes = 50 << 20

// maxFileBytesCeiling bounds maxFileBytes: a file goes through the archive and the intake whole.
const maxFileBytesCeiling = 1 << 30

// MaxFile is the largest file e takes in.
func (e Endpoint) MaxFile() int64 {
	if e.MaxFileBytes > 0 {
		return e.MaxFileBytes
	}
	return DefaultMaxFileBytes
}

// Environments a configuration names: those of the api's environments table (#274).
func validEnvironment(env string) bool { return env == "test" || env == "production" }

// endpoints counts the names that may label a metric: the endpoints, and those that the uploads of the
// users of the SFTP gateway are recorded through.
func (c *Config) endpoints() int {
	n := len(c.Endpoints) + 1
	if c.SFTPGateway != nil {
		n += len(c.SFTPGateway.Endpoints)
	}
	return n
}

// EndpointEnvironment is the environment an endpoint serves: its own, or else the intake's.
func (c *Config) EndpointEnvironment(e Endpoint) string {
	if e.Environment != "" {
		return e.Environment
	}
	if c.Intake != nil {
		return c.Intake.Environment
	}
	return ""
}

// Environments are the environments the intake records files in: its own, those of the endpoints
// that are polled, and those of the SFTP gateway's users. Sorted, each once.
func (c *Config) Environments() []string {
	var all []string
	if c.Intake != nil {
		all = append(all, c.Intake.Environment)
	}
	for _, e := range c.Endpoints {
		if e.Poll != nil {
			all = append(all, c.EndpointEnvironment(e))
		}
	}
	if g := c.SFTPGateway; g != nil {
		for _, environment := range g.Environments {
			all = append(all, environment)
		}
	}
	slices.Sort(all)
	return slices.Compact(all)
}

// GatewayEnvironment is the environment of an SFTPGo user's uploads.
func (c *Config) GatewayEnvironment(user string) string {
	if g := c.SFTPGateway; g != nil && g.Environments[user] != "" {
		return g.Environments[user]
	}
	if c.Intake != nil {
		return c.Intake.Environment
	}
	return ""
}

func (e *Endpoint) validate() error {
	if !endpointName.MatchString(e.Name) {
		return errors.New("name must be lower case letters, digits, '.', '_' or '-'")
	}
	if e.MaxFileBytes < 0 || e.MaxFileBytes > maxFileBytesCeiling {
		return fmt.Errorf("maxFileBytes must be from 1 to %d", maxFileBytesCeiling)
	}
	if p := e.Poll; p != nil {
		if p.MaxFailures < 0 || p.MaxFailures > 1000 {
			return errors.New("poll.maxFailures must be from 1 to 1000")
		}
		if p.QuarantineDir != "" && e.Kind != KindSFTP && e.Kind != KindFTP {
			return errors.New("poll.quarantineDir is for sftp and ftp endpoints: a drop folder sets aside to its error folder")
		}
	}
	if e.ID != "" && !endpointID.MatchString(e.ID) {
		return errors.New("id must be the api's endpoint id: digits, without a leading zero")
	}
	if e.ID == "" && len(secret.StoredFields(e)) > 0 {
		return errors.New("stored secrets need the endpoint's id")
	}
	set := 0
	for _, p := range []bool{e.SFTP != nil, e.FTP != nil, e.Folder != nil, e.IMAP != nil, e.SMTP != nil, e.Webhook != nil} {
		if p {
			set++
		}
	}
	if set != 1 {
		return errors.New("set exactly one of sftp, ftp, folder, imap, smtp or webhook")
	}
	var err error
	switch e.Kind {
	case KindSFTP:
		if e.SFTP == nil {
			return errors.New("kind sftp needs an sftp section")
		}
		err = e.SFTP.Validate()
	case KindFTP:
		if e.FTP == nil {
			return errors.New("kind ftp needs an ftp section")
		}
		err = e.FTP.Validate()
	case KindFolder:
		if e.Folder == nil {
			return errors.New("kind folder needs a folder section")
		}
		err = e.Folder.Validate()
	case KindIMAP:
		if e.IMAP == nil || e.Poll == nil {
			return errors.New("kind imap needs an imap section and poll")
		}
		err = e.IMAP.Validate()
	case KindSMTP:
		if e.SMTP == nil || len(e.SMTP.To) == 0 {
			return errors.New("kind smtp needs an smtp section with recipients")
		}
		err = e.SMTP.Validate()
		for _, to := range e.SMTP.To {
			if addressErr := email.CheckAddress(to); addressErr != nil {
				err = errors.Join(err, fmt.Errorf("smtp to %q: %w", to, addressErr))
			}
		}
		if b := e.SMTP.Body; b != "" && b != BodyAttachment && b != BodyInlineText {
			err = errors.Join(err, fmt.Errorf("smtp body must be %q or %q, got %q", BodyAttachment, BodyInlineText, b))
		}
	case KindWebhook:
		if e.Webhook == nil {
			return errors.New("kind webhook needs a webhook section")
		}
		err = e.Webhook.Validate()
	default:
		return fmt.Errorf("unknown kind %q", e.Kind)
	}
	if e.Poll != nil {
		if e.Kind == KindSMTP || e.Kind == KindWebhook {
			err = errors.Join(err, errors.New("only sftp, ftp, folder and imap endpoints poll"))
		}
		if e.Poll.Interval < Duration(time.Second) {
			err = errors.Join(err, errors.New("poll.interval must be at least 1s"))
		}
	}
	if e.Push != nil && e.Kind != KindSFTP && e.Kind != KindFTP {
		err = errors.Join(err, errors.New("push is for sftp and ftp endpoints"))
	}
	return err
}

func bytesReader(b []byte) *bytes.Reader { return bytes.NewReader(b) }
