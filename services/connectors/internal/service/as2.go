package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// AS2Options says how this service works with the AS2 gateway (infra/as2-gateway). It comes from the
// environment, not from the configuration file: compose.as2.yaml sets it for both containers. The
// endpoints and the certificates come from the database.
type AS2Options struct {
	Folders   as2.Folders
	Addresses as2.Addresses
	// RelayPort is where the gateway's requests to the partners come in.
	RelayPort int
}

// DefaultRelayPort is the port of the relay.
const DefaultRelayPort = 8090

// AS2FromEnv reads LIBREDI_AS2_EXCHANGE_DIR, LIBREDI_AS2_CONFIG_DIR, LIBREDI_AS2_PUBLIC_URL,
// LIBREDI_AS2_RELAY_URL and LIBREDI_AS2_RELAY_PORT: nil without the first one, when the deployment has
// no AS2 gateway.
func AS2FromEnv(getenv func(string) string) (*AS2Options, error) {
	exchange := getenv("LIBREDI_AS2_EXCHANGE_DIR")
	if exchange == "" {
		return nil, nil
	}
	o := &AS2Options{
		Folders:   as2.Folders{Exchange: exchange, Config: getenv("LIBREDI_AS2_CONFIG_DIR")},
		Addresses: as2.Addresses{Public: getenv("LIBREDI_AS2_PUBLIC_URL"), Relay: getenv("LIBREDI_AS2_RELAY_URL")},
		RelayPort: DefaultRelayPort,
	}
	var errs []error
	if !filepath.IsAbs(o.Folders.Exchange) || !filepath.IsAbs(o.Folders.Config) {
		errs = append(errs, errors.New("LIBREDI_AS2_EXCHANGE_DIR and LIBREDI_AS2_CONFIG_DIR must be absolute paths"))
	}
	if v := getenv("LIBREDI_AS2_RELAY_PORT"); v != "" {
		port, err := strconv.Atoi(v)
		if err != nil || port < 1 || port > 65535 {
			errs = append(errs, errors.New("LIBREDI_AS2_RELAY_PORT must be a port"))
		}
		o.RelayPort = port
	}
	if o.Addresses.Relay == "" {
		o.Addresses.Relay = fmt.Sprintf("http://connectors:%d", o.RelayPort)
	}
	if err := o.Addresses.Validate(); err != nil {
		errs = append(errs, fmt.Errorf("LIBREDI_AS2_PUBLIC_URL, LIBREDI_AS2_RELAY_URL: %w", err))
	}
	return o, errors.Join(errs...)
}

// as2Endpoints are the destinations of the AS2 gateway. Its methods work on nil: a deployment
// without the gateway has none.
type as2Endpoints struct {
	gateway  *as2.Gateway
	open     func(ctx context.Context, ref string) (io.ReadCloser, error)
	receipts sync.Map // job id -> *resultReceipt, between the end of a delivery and its result
	now      func() time.Time
}

// appearsWithin is how long after a job was sent its endpoint may still be unknown here: the
// configuration is read again every ten seconds.
const appearsWithin = time.Minute

func (a *as2Endpoints) has(environment, name string) bool {
	if a == nil {
		return false
	}
	_, ok := a.gateway.Find(environment, name)
	return ok
}

func (a *as2Endpoints) serves(environment string) bool {
	return a != nil && a.gateway.Serves(environment)
}

func (a *as2Endpoints) mayAppear(enqueued time.Time) bool {
	return a != nil && !enqueued.IsZero() && a.now().Sub(enqueued) < appearsWithin
}

// sender is what delivers through an AS2 endpoint. It never waits for the partner: the job is given
// back while the gateway has the message, and looked at again (as2.Outbox.Deliver).
func (a *as2Endpoints) sender(environment, name, jobID string) (sender, bool) {
	e, ok := a.gateway.Find(environment, name)
	if !ok {
		return nil, false
	}
	return func(ctx context.Context, d Delivery) error {
		receipt, err := a.gateway.Deliver(ctx, e, as2.Delivery{Key: deliveryKey(d), FileName: d.FileName,
			Open: func(ctx context.Context) (io.ReadCloser, error) { return a.open(ctx, d.Ref) }})
		if err != nil {
			return err
		}
		a.receipts.Store(jobID, &resultReceipt{Kind: "as2-mdn", MessageID: printable(receipt.MessageID, 255),
			Disposition: printable(receipt.Disposition, 255), MIC: printable(receipt.MIC, 255),
			At: receipt.At.UTC().Format(time.RFC3339Nano)})
		return nil
	}, true
}

// receipt takes the receipt of a job that just ended.
func (a *as2Endpoints) receipt(jobID string) *resultReceipt {
	if a == nil {
		return nil
	}
	r, ok := a.receipts.LoadAndDelete(jobID)
	if !ok {
		return nil
	}
	return r.(*resultReceipt)
}

// printable keeps what a partner wrote within what the contract takes: printable ASCII, cut.
func printable(text string, most int) string {
	text = strings.Map(func(c rune) rune {
		if c > unicode.MaxASCII || !unicode.IsPrint(c) {
			return -1
		}
		return c
	}, text)
	return text[:min(most, len(text))]
}

// as2Error gives the code and the text of a delivery that failed for a reason of AS2, nil for any
// other error.
func as2Error(err error) *resultError {
	detail := func(text string, of error) string { // the gateway's or RFC 4130's words, never the partner's
		if _, rest, ok := strings.Cut(err.Error(), of.Error()+": "); ok {
			return text + " (" + rest + ")."
		}
		return text + "."
	}
	switch {
	case errors.Is(err, as2.ErrNotReady):
		return &resultError{"AS2_NOT_READY", "The AS2 endpoint cannot send: its settings or a certificate are missing or wrong. The connectors' log says which."}
	case errors.Is(err, as2.ErrRefused):
		return &resultError{"AS2_REFUSED", detail("The partner answered that it did not take the message", as2.ErrRefused)}
	case errors.Is(err, as2.ErrReceipt):
		return &resultError{"AS2_RECEIPT_INVALID", detail("The partner answered with a receipt that proves nothing", as2.ErrReceipt)}
	case errors.Is(err, as2.ErrNoReceipt):
		return &resultError{"AS2_NO_RECEIPT", "The partner sent no receipt: it may have the message, ask it before sending again."}
	case errors.Is(err, as2.ErrInterrupted):
		return &resultError{"AS2_GATEWAY_STOPPED", "The AS2 gateway did not finish the delivery. The partner may have the message."}
	case errors.Is(err, as2.ErrAnswer):
		return &resultError{"AS2_HTTP_ERROR", "The partner's AS2 server answered with an HTTP error."}
	case errors.Is(err, as2.ErrUntrusted):
		return &resultError{"CERTIFICATE_UNTRUSTED", "The certificate of the partner's server is not trusted or has expired."}
	}
	return nil
}

// addAS2 builds the side of the AS2 gateway and adds it to what the service runs.
func (s *Service) addAS2(cfg *Config, opt Options, getenv func(string) string, in *intake.Client, leaser lease.Leaser, owner string) error {
	if cfg.Database.IsZero() || in == nil {
		return errors.New("the AS2 gateway needs database and intake in the configuration: its partners and certificates come from the first, and the files it receives go to the second")
	}
	dsn, err := cfg.Database.Resolve(getenv)
	if err != nil {
		return err
	}
	pool, err := newPool(context.Background(), string(dsn), as2Connections)
	if err != nil {
		return fmt.Errorf("database: %w", err)
	}
	s.closers = append(s.closers, pool.Close)
	var ring *secret.Keyring // without it our keys do not open, and the endpoints say so
	if value := getenv(secret.KeysVariable); strings.TrimSpace(value) != "" {
		if ring, err = secret.ParseKeyring(value); err != nil {
			return err
		}
	}
	log := s.log.With("component", "as2")
	g := &as2.Gateway{
		Source: &as2.Database{DB: pool, Keyring: ring}, Folders: opt.AS2.Folders, Addresses: opt.AS2.Addresses,
		Leases: leaser, Owner: owner, Log: log, Metrics: as2.NewMetrics(opt.Metrics),
		Outbox: as2.Outbox{Folders: opt.AS2.Folders},
	}
	g.Inbox = &as2.Inbox{
		Folders: opt.AS2.Folders, Archive: s.archive,
		Record: func(ctx context.Context, e as2.Endpoint, m as2.Message, ref archive.Ref, size int64) error {
			return s.recordAS2(ctx, in, e, m, ref, size)
		},
		SetAside: func(e as2.Endpoint, m as2.Message, code string) {
			s.metrics.incPair(func(m *serviceMetrics) *obs.Metric { return m.quarantined }, e.Name, code)
			log.Error("a file received over AS2 is set aside: the partner has its receipt, and a person must look",
				"endpoint", e.Name, "environment", e.Environment, "code", code, "size", m.Size)
			log.Debug("a file received over AS2 is set aside", "endpoint", e.Name, "as2MessageId", m.MessageID, "fileName", m.FileName)
		},
		Failed: func(e as2.Endpoint, err error) {
			s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.pollErrors }, e.Name)
			obs.LogError(context.Background(), log, "the files received over AS2 wait", err, "endpoint", e.Name, "environment", e.Environment)
		},
	}
	g.Relay = &as2.Relay{Endpoint: g.Endpoint, Folders: opt.AS2.Folders, Log: log, Client: as2.NewClient()}
	s.as2 = &as2Endpoints{gateway: g, open: s.open, now: s.clock}
	// The port is taken now: a second service on it stops the start-up rather than every delivery.
	listener, err := net.Listen("tcp", fmt.Sprintf(":%d", opt.AS2.RelayPort))
	if err != nil {
		return fmt.Errorf("the relay of the AS2 gateway: %w", err)
	}
	s.closers = append(s.closers, func() { _ = listener.Close() })
	s.pollers = append(s.pollers, func(ctx context.Context) { g.Run(ctx, listener, relayGrace) })
	return nil
}

const (
	// as2Connections is the size of the pool of the AS2 configuration: a short statement at a time.
	as2Connections = 2
	// relayGrace is how long the requests to the partners may finish when the service stops.
	relayGrace = 8 * time.Second
)

// recordAS2 gives a received file to the intake. The key has the Message-ID: a partner that sends a
// message again, for want of our receipt, gives one message; the same content in another message is the
// intake's to call a duplicate.
func (s *Service) recordAS2(ctx context.Context, in *intake.Client, e as2.Endpoint, m as2.Message, ref archive.Ref, size int64) error {
	trace := obs.NewTrace()
	log := s.log.With(obs.WorkFields(trace, "", "")...).With("endpoint", e.Name)
	if err := record(obs.WithTrace(ctx, trace), in, intake.File{
		Ref: ref, Size: size, IdempotencyKey: "connectors:" + e.Name + ":" + string(ref) + ":" + as2.MessageKey(m.MessageID),
		EndpointID: e.Name, RemoteName: m.FileName, PartnerID: e.Partner, Environment: e.Environment,
	}); err != nil {
		obs.LogWarn(ctx, log, intakeFailure(err), err)
		return err
	}
	s.metrics.inc(func(m *serviceMetrics) *obs.Metric { return m.received }, e.Name)
	log.Info("file received", "size", size, "encrypted", m.Encrypted)
	log.Debug("file received", "fileName", m.FileName, "archiveSha256", string(ref), "as2MessageId", m.MessageID)
	return nil
}
