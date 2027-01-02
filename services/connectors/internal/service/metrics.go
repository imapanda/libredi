package service

import (
	"context"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
)

// mailSetAside is the code of a mail in the error mailbox: it holds no file that can be taken.
const mailSetAside = "MAIL"

// quarantineCodes are the codes a file is set aside under (remote.Poller, dropfolder.Watcher), and
// that of a mail. Those of a file received over AS2 are as2QuarantineCodes.
var quarantineCodes = []string{"FAILED", "REFUSED", "TOO_LARGE", mailSetAside}

var as2QuarantineCodes = []string{as2.CodeRefused, as2.CodeDamaged}

// notAllowed is the reason of a mail whose sender is not in allowedSenders.
const notAllowed = "sender_not_allowed"

// refusalReasons are the reasons a mail is refused for its sender (docs/connectors.md, files in).
var refusalReasons = []string{notAllowed, email.ReasonNoSender, email.ReasonNoVerdict, email.ReasonOtherServer, email.ReasonUnreadable,
	email.ReasonNotChecked, email.ReasonAmbiguous, email.ReasonOtherDomain, email.ReasonNoSignature,
	email.ReasonOddSignature, email.ReasonSeveralSenders, "result_none", "result_fail", "result_policy",
	"result_neutral", "result_temperror", "result_permerror", "result_other"}

// serviceMetrics are the metrics of the service (docs/observability.md, docs/health-dashboards.md).
// The labels endpoint and environment are the names of the configuration, a set that is known at
// start; a name may be used in both environments, so an endpoint is always told with its own.
type serviceMetrics struct {
	depth, oldest *obs.Metric

	// By endpoint and environment.
	received, delivered, deliveryErrors           *obs.Metric
	pollErrors, lastPoll, lastCleanPoll, interval *obs.Metric
	tooLarge, quarantined, refused, disabled      *obs.Metric
	filesChanging                                 *obs.Metric
	letIn                                         *obs.Metric
	intakeRefusals, intakeTurnedOff, lastRefusal  *obs.Metric
	certExpiry, certDays, untrusted               *obs.Metric

	// Of the sweeper of the SFTP gateway.
	swept, sweepErrors, lastSweep, lastCleanSweep, sweepInterval, filesLeft, unswept *obs.Metric
	waiting, oldestWaiting                                                           *obs.Metric
	uploads                                                                          *obs.Metric // the calls of its hook
}

func newServiceMetrics(r *obs.Registry, endpoints int) *serviceMetrics {
	if r == nil {
		return nil
	}
	// A metric by endpoint holds every endpoint of the configuration, however many there are: the
	// bound of a metric is against labels made of input, which these are not.
	most := max(obs.MostSeries, 2*(endpoints+1)*len(quarantineCodes))
	byEndpoint := func(m *obs.Metric) *obs.Metric { return m.AtMost(most) }
	return &serviceMetrics{
		depth:  r.Gauge("libredi_queue_depth", "Jobs of a queue that can be taken now", "queue"),
		oldest: r.Gauge("libredi_queue_oldest_message_age_seconds", "How long the job of a queue that has been ready the longest has waited to be taken; 0 when none is ready", "queue"),

		received:        byEndpoint(r.Counter("libredi_connector_files_received_total", "Files received from an endpoint and recorded by the intake", "endpoint", "environment")),
		delivered:       byEndpoint(r.Counter("libredi_connector_files_delivered_total", "Files delivered to an endpoint", "endpoint", "environment")),
		deliveryErrors:  byEndpoint(r.Counter("libredi_connector_delivery_errors_total", "Attempts to deliver a file to an endpoint that failed", "endpoint", "environment")),
		pollErrors:      byEndpoint(r.Counter("libredi_connector_poll_errors_total", "Polls or scans of an endpoint that failed", "endpoint", "environment")),
		lastPoll:        byEndpoint(r.Gauge("libredi_connector_last_poll_timestamp_seconds", "When a poll of an endpoint last went through its whole listing, whatever became of each file; when the connectors started, until the first one", "endpoint", "environment")),
		lastCleanPoll:   byEndpoint(r.Gauge("libredi_connector_last_clean_poll_timestamp_seconds", "When a poll of an endpoint last ended without any file failing; when the connectors started, until the first one", "endpoint", "environment")),
		interval:        byEndpoint(r.Gauge("libredi_connector_poll_interval_seconds", "How often an endpoint is polled, as configured", "endpoint", "environment")),
		tooLarge:        byEndpoint(r.Counter("libredi_connector_files_too_large_total", "Files over the maxFileBytes of their endpoint, left at their source", "endpoint", "environment")),
		filesChanging:   byEndpoint(r.Gauge("libredi_connector_files_changing", "Files of an endpoint whose size or time changed at every poll for an hour or more: they are not taken", "endpoint", "environment")),
		quarantined:     byEndpoint(r.Counter("libredi_connector_files_quarantined_total", "Files of a source endpoint set aside: refused for good (REFUSED), over the limit (TOO_LARGE), failed too many polls in a row (FAILED), a mail without a file to take (MAIL), or a file of the AS2 gateway that is not the one it describes (DAMAGED)", "endpoint", "environment", "code")),
		refused:         r.Counter("libredi_connector_mails_refused_total", "Mails of a mailbox refused for their sender, by reason: not in allowedSenders, or why the receiving mail server does not vouch for it", "endpoint", "environment", "reason").AtMost(max(obs.MostSeries, 2*(endpoints+1)*len(refusalReasons))),
		disabled:        byEndpoint(r.Gauge("libredi_connector_endpoint_disabled", "1 for an endpoint left off: its configuration cannot be used, or its server refuses the connectors, which try it again every hour", "endpoint", "environment")),
		letIn:           byEndpoint(r.Counter("libredi_connector_mails_own_results_let_in_total", "Mails of a mailbox that came with an Authentication-Results header of the mail server's own id, which that server should remove, each time one is read", "endpoint", "environment")),
		intakeRefusals:  byEndpoint(r.Counter("libredi_connector_intake_refusals_total", "Files of an endpoint left at their source because the api refused the connectors rather than the file: their token, or what the configuration says", "endpoint", "environment")),
		intakeTurnedOff: byEndpoint(r.Counter("libredi_connector_intake_turned_off_total", "Files of an endpoint left at their source because an administrator turned the endpoint or its partner off in the api", "endpoint", "environment")),
		lastRefusal:     byEndpoint(r.Gauge("libredi_connector_last_intake_refusal_timestamp_seconds", "When the api last refused the connectors for a file of an endpoint", "endpoint", "environment")),
		certExpiry:      byEndpoint(r.Gauge("libredi_connector_certificate_expiry_timestamp_seconds", "When the TLS certificate of an endpoint expires, as the last check that reached it read", "endpoint", "environment")),
		certDays:        byEndpoint(r.Gauge("libredi_connector_certificate_days_left", "Days that were left, at the last check, before the TLS certificate of an endpoint expires", "endpoint", "environment")),
		untrusted:       byEndpoint(r.Gauge("libredi_connector_endpoint_untrusted", "1 while the host key or the certificate of an endpoint is refused", "endpoint", "environment")),

		swept:          r.Counter("libredi_sftp_gateway_swept_total", "Files a failed hook call left in an in folder of the SFTP gateway, by what the sweeper did: recorded, rejected (set aside for good) or failed (tried again)", "outcome"),
		sweepErrors:    r.Counter("libredi_sftp_gateway_sweep_errors_total", "Sweeps of the SFTP gateway in which a file or the folder of a user failed"),
		lastSweep:      r.Gauge("libredi_sftp_gateway_last_sweep_timestamp_seconds", "When a sweep last read the in folder of at least one user; when the connectors started, until the first one"),
		lastCleanSweep: r.Gauge("libredi_sftp_gateway_last_clean_sweep_timestamp_seconds", "When a sweep of the SFTP gateway last ended without an error; when the connectors started, until the first one"),
		sweepInterval:  r.Gauge("libredi_sftp_gateway_sweep_interval_seconds", "How often the SFTP gateway is swept, as configured"),
		filesLeft:      r.Gauge("libredi_sftp_gateway_files_left", "Files that have stayed in an in folder of the SFTP gateway for more than a day, whatever keeps them there"),
		unswept:        r.Gauge("libredi_sftp_gateway_unswept_users", "Users of the SFTP gateway the sweeper cannot look at, SFTPGo refusing it or having no in folder for them: an upload whose hook call failed stays there"),
		waiting:        r.Gauge("libredi_sftp_gateway_waiting_files", "Files of the SFTP gateway's users that wait to be sent again after a failed hook call, at the last sweep"),
		oldestWaiting:  r.Gauge("libredi_sftp_gateway_oldest_waiting_seconds", "Age of the oldest file that waits to be sent again after a failed hook call, at the last sweep; 0 when none does"),
		uploads:        r.Counter("libredi_sftp_gateway_uploads_total", "Calls of the SFTP gateway's hook, by how they ended: recorded, refused for good, unnamed (sftpGateway.endpoints does not name the user, so nothing takes its files), failed or crowded (the sweeper sends those two again), denied (the password of the rules is not the connectors'), invalid (not a call of the rules) or skipped (a name that is not a file to record)", "outcome"),
	}
}

// endpoint are the metrics of one endpoint in its environment. They count nothing without a registry.
func (s *Service) endpoint(environment, name string) endpointMetrics {
	return endpointMetrics{s: s, name: name, environment: environment}
}

type endpointMetrics struct {
	s                 *Service
	name, environment string
}

func (e endpointMetrics) inc(c func(*serviceMetrics) *obs.Metric, labels ...string) {
	if m := e.s.metrics; m != nil {
		c(m).Inc(append([]string{e.name, e.environment}, labels...)...)
	}
}

// source starts the series of an endpoint that is polled, its counters at zero: Prometheus sees
// only the increase of a counter it has read before, and would miss the first error.
func (e endpointMetrics) source(interval time.Duration) {
	m := e.s.metrics
	if m == nil {
		return
	}
	for _, c := range []*obs.Metric{m.received, m.pollErrors, m.tooLarge} {
		c.Add(0, e.name, e.environment)
	}
	for _, code := range quarantineCodes {
		m.quarantined.Add(0, e.name, e.environment, code)
	}
	m.interval.Set(interval.Seconds(), e.name, e.environment)
	e.polled(true)
}

// mailbox starts the series of an endpoint that is a mailbox, beside those of source.
func (e endpointMetrics) mailbox() {
	if m := e.s.metrics; m != nil {
		for _, reason := range refusalReasons {
			m.refused.Add(0, e.name, e.environment, reason)
		}
		m.letIn.Add(0, e.name, e.environment)
	}
}

// destination starts the series of an endpoint that files are delivered to.
func (e endpointMetrics) destination() {
	if m := e.s.metrics; m != nil {
		m.delivered.Add(0, e.name, e.environment)
		m.deliveryErrors.Add(0, e.name, e.environment)
	}
}

// as2 starts the series of an AS2 endpoint, which both sends and receives.
func (e endpointMetrics) as2() {
	m := e.s.metrics
	if m == nil {
		return
	}
	for _, c := range []*obs.Metric{m.received, m.pollErrors, m.intakeRefusals, m.intakeTurnedOff} {
		c.Add(0, e.name, e.environment)
	}
	for _, code := range as2QuarantineCodes {
		m.quarantined.Add(0, e.name, e.environment, code)
	}
	e.destination()
}

// polled says that a poll went through its listing (Poller.Polled): the endpoint answers, and is read.
func (e endpointMetrics) polled(clean bool) {
	m := e.s.metrics
	if m == nil {
		return
	}
	now := float64(e.s.clock().Unix())
	m.lastPoll.Set(now, e.name, e.environment)
	m.disabled.Set(0, e.name, e.environment)
	if clean {
		m.lastCleanPoll.Set(now, e.name, e.environment)
	}
}

// changing says how many files of the endpoint never stay as they are (Poller.Changing).
func (e endpointMetrics) changing(files int) {
	if m := e.s.metrics; m != nil {
		m.filesChanging.Set(float64(files), e.name, e.environment)
	}
}

// failed counts a poll that ended with an error.
func (e endpointMetrics) failed() {
	e.inc(func(m *serviceMetrics) *obs.Metric { return m.pollErrors })
}

// stopped counts and logs a poll that ended with an error. One that only met what an administrator
// turned off in the api is a clean one: no alert follows from it, however long it lasts.
func (e endpointMetrics) stopped(ctx context.Context, msg string, err error) {
	if turnedOff(err) {
		e.polled(true)
		obs.LogWarn(ctx, e.s.log, msg, err, "endpoint", e.name)
		return
	}
	e.failed()
	obs.LogError(ctx, e.s.log, msg, err, "endpoint", e.name)
}

// off says that the endpoint is not served until a person fixes it.
func (e endpointMetrics) off() {
	if m := e.s.metrics; m != nil {
		m.disabled.Set(1, e.name, e.environment)
	}
}

// gateway starts the series of the sweeper of the SFTP gateway.
func (m *serviceMetrics) gateway(interval time.Duration, now time.Time) {
	if m == nil {
		return
	}
	for _, outcome := range []string{"recorded", "rejected", "failed"} {
		m.swept.Add(0, outcome)
	}
	m.sweepErrors.Add(0)
	m.sweepInterval.Set(interval.Seconds())
	m.lastSweep.Set(float64(now.Unix()))
	m.lastCleanSweep.Set(float64(now.Unix()))
	m.sweptElsewhere()
}

// sweptElsewhere says that another replica sweeps, and tells what it finds: a figure this one left
// from before would stay for good.
func (m *serviceMetrics) sweptElsewhere() {
	if m != nil {
		m.filesLeft.Set(0)
		m.unswept.Set(0)
		m.waiting.Set(0)
		m.oldestWaiting.Set(0)
	}
}

// sweep tells what a sweep of the SFTP gateway did. The gateway answers when it gave the in folder of
// one user at least: when it gives none, it is down, or refuses the connectors' key.
func (m *serviceMetrics) sweep(report sftpgateway.SweepReport, folders sftpgateway.Folders, err error, users int, now time.Time) {
	if m == nil {
		return
	}
	m.swept.Add(float64(report.Recorded), "recorded")
	m.swept.Add(float64(report.Rejected), "rejected")
	m.swept.Add(float64(report.Failed), "failed")
	m.unswept.Set(float64(report.Unswept))
	if folders.Listed == 0 && users > 0 {
		return
	}
	m.lastSweep.Set(float64(now.Unix()))
	m.filesLeft.Set(float64(folders.Left))
	if err == nil || turnedOff(err) {
		m.lastCleanSweep.Set(float64(now.Unix()))
	}
}

// wait tells what a sweep left for the next one: the files of failed hook calls, and the age of the oldest.
func (m *serviceMetrics) wait(files int, oldest time.Duration) {
	if m != nil {
		m.waiting.Set(float64(files))
		m.oldestWaiting.Set(oldest.Seconds())
	}
}

// hooked counts a call of the gateway's hook, by how it ended.
func (m *serviceMetrics) hooked(outcome string) {
	if m != nil {
		m.uploads.Inc(outcome)
	}
}

func (m *serviceMetrics) sweepFailed() {
	if m != nil {
		m.sweepErrors.Inc()
	}
}
