package conntest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-smtp"

	"github.com/imapanda/libredi/services/connectors/internal/certcheck"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/generated/api"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
	"github.com/imapanda/libredi/services/connectors/internal/service"
)

// Levels of a Check.
const (
	Pass = "pass"
	Warn = "warn"
	Fail = "fail"
)

// Check is what CheckConfigured found of one endpoint of the configuration, or of the intake.
// Its texts are generic: no address, no account, no file name, never what a server answered.
type Check struct {
	Level string
	// Name is "<environment>/<endpoint>", or "intake/<environment>".
	Name    string
	Message string
	Next    string // what to do about it; empty for a Pass
}

// How long the whole check takes, whatever the number of endpoints: with these, 500 partners that
// all accept a connection and never answer are each tested, in less than two and a half minutes.
// scripts/diagnose.sh waits for three: this must end first, or what was found would be lost.
const (
	checkedAtOnce = 32
	checkTimeout  = 9 * time.Second
	allChecksIn   = 160 * time.Second
)

// Warnings about what expires: as the certificate alerts (30 days), and the docs on tokens.
const expiresSoon = 30 * 24 * time.Hour

// next says what to do about a failure code.
var next = map[string]string{
	"SECRET_UNAVAILABLE": "give the endpoint the variable, file or stored secret it names, readable by LIBREDI_UID " +
		"(docs/connectors.md#in-compose)",
	"DNS_FAILED":            "check the host of the endpoint, and the DNS of this machine",
	"CONNECT_FAILED":        "check the host and port with the partner, and that this machine may reach them (firewalls on both sides)",
	"DESTINATION_FORBIDDEN": "a private address needs an entry in egress.allow of connectors.json (docs/connectors.md#outbound-destinations)",
	"TIMEOUT":               "check the host and port with the partner, and that this machine may reach them (firewalls on both sides)",
	"TLS_EXPIRED":           "ask the partner for a renewed certificate (docs/operations.md#a-certificate-or-a-host-key)",
	"TLS_UNTRUSTED":         "check the name and the authority of the certificate, caFile for a private one (docs/operations.md#a-certificate-or-a-host-key)",
	"TLS_FAILED":            "check the tls setting and the port of the endpoint with the partner",
	"HOST_KEY_MISMATCH":     "confirm the new fingerprint with the partner by another channel before pinning it (docs/operations.md#a-certificate-or-a-host-key)",
	"SSH_FAILED":            "check with the partner that an SFTP server answers on that port, and its key types",
	"AUTHENTICATION_FAILED": "check the user and the secret with the partner, then store the new one and restart the connectors",
	"FOLDER_MISSING":        "create the folder, or fix its name in the endpoint",
	"PERMISSION_DENIED":     "give the account (for a local folder, LIBREDI_UID) the right to read and write the folder",
	"LIST_FAILED":           "check the folder of the endpoint with the partner",
	"SESSION_REFUSED":       "ask who runs the relay whether it takes mail from the address of this machine",
}

// CheckConfigured tests every endpoint of cfg as its transfers would reach it, with the secrets
// the service uses, and transfers nothing: it connects, checks the certificate or the host key,
// logs in, and lists the folder of an endpoint that has one. It also asks the api whether it takes
// the intake token, and has the endpoints files come through. It calls found with each Check as soon
// as it has it, one at a time: what is known is not lost if the caller is stopped. It always ends,
// with a Check for every endpoint, those it had no time to test included.
//
// It is for the command of an operator on the machine itself: unlike the connection test the api
// calls (Handler), its settings come from the configuration file alone, as the transfers', so an
// endpoint reads its secrets wherever the configuration says they are.
//
// In shadow mode (docs/pilot.md), it reaches no endpoint: a folder that is polled is the only one in
// use, and the others are said not to be. The intake is asked all the same, as the api is the
// installation's own.
func CheckConfigured(ctx context.Context, cfg *service.Config, getenv func(string) string, opener Opener, shadow bool, found func(Check)) {
	checker{timeout: checkTimeout, total: allChecksIn, shadow: shadow}.run(ctx, cfg, getenv, opener, found)
}

// checker holds the times of CheckConfigured, which its tests shorten.
type checker struct {
	timeout, total time.Duration
	shadow         bool
}

func (c checker) run(ctx context.Context, cfg *service.Config, getenv func(string) string, opener Opener, found func(Check)) {
	ctx, cancel := context.WithTimeout(ctx, c.total)
	defer cancel()
	end, _ := ctx.Deadline()
	tester := &Tester{Getenv: getenv, Opener: opener, Endpoints: DestinationsFrom(cfg), Timeout: c.timeout, Shadow: c.shadow, configured: filesOf(cfg)}
	var one sync.Mutex
	report := func(name string, check Check) {
		one.Lock()
		defer one.Unlock()
		check.Name = name
		found(check)
	}
	// The intake first: it is one question, and the one that says whether any file is taken in.
	for _, check := range checkIntake(ctx, cfg, getenv, c.timeout, time.Now()) {
		report(check.Name, check)
	}
	slots := make(chan struct{}, checkedAtOnce)
	var wg sync.WaitGroup
	for _, e := range cfg.Endpoints {
		name := cfg.EndpointEnvironment(e) + "/" + e.Name
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
		}
		// By the clock too: on a busy machine the context ends a little after its time, and every endpoint
		// of that moment would be said not to answer.
		if ctx.Err() != nil || !time.Now().Before(end) {
			report(name, Check{Level: Fail, Message: "not tested: the time of the whole check ran out",
				Next: "fix the endpoints that do not answer, then run it again"})
			continue
		}
		wg.Go(func() {
			defer func() { <-slots }()
			report(name, tester.endpoint(ctx, e))
		})
	}
	wg.Wait()
}

// filesOf are the files and folders of this machine that the endpoints of cfg name, as they name them.
func filesOf(cfg *service.Config) []string {
	files := []string{} // never nil, which would be a test asked of the service
	for _, e := range cfg.Endpoints {
		files = append(files, secret.FileNames(e)...)
		if e.SFTP != nil {
			files = append(files, e.SFTP.KnownHostsFile)
		}
		if e.FTP != nil {
			files = append(files, e.FTP.CAFile)
		}
		if e.IMAP != nil {
			files = append(files, e.IMAP.CAFile)
		}
		if e.SMTP != nil {
			files = append(files, e.SMTP.CAFile)
		}
		if e.Folder != nil {
			files = append(files, e.Folder.Dir)
		}
	}
	return slices.DeleteFunc(files, func(file string) bool { return file == "" })
}

// endpoint tests one endpoint of the configuration, within the time of a test.
func (t *Tester) endpoint(ctx context.Context, e service.Endpoint) Check {
	ctx, cancel := context.WithTimeout(ctx, t.Timeout)
	defer cancel()
	// Before anything of the endpoint is read, its secrets first, as the service does.
	if t.Shadow && (e.Kind != service.KindFolder || e.Poll == nil) {
		if e.Poll != nil {
			return Check{Level: Pass, Message: "shadow mode: it is not polled, and was not reached"}
		}
		return Check{Level: Pass, Message: "shadow mode: it was not reached, and what goes to it is written in the shadow folder"}
	}
	// A mailbox whose senders cannot be checked is off, whatever its server answers.
	if e.IMAP != nil && e.IMAP.SenderCheck() != nil {
		return Check{Level: Fail, Message: "the mailbox is not polled: its senders cannot be checked (SENDER_CHECK_NOT_CONFIGURED)",
			Next: "set authServId, the id your mail server writes in its Authentication-Results headers, then restart the connectors (docs/connectors.md#files-in)"}
	}
	// A webhook is signed, which its connection does not show: its secret must be there.
	if e.Webhook != nil {
		hook := *e.Webhook
		err := t.openSecrets(ctx, e.ID, &hook)
		if err == nil {
			_, err = hook.Secret.Resolve(t.Getenv)
		}
		if err != nil {
			return Check{Level: Fail, Message: messages["SECRET_UNAVAILABLE"], Next: next["SECRET_UNAVAILABLE"]}
		}
	}
	var result Result
	var err error
	if e.SMTP != nil {
		result, err = t.smtp(ctx, *e.SMTP, e.ID)
	} else {
		var req Request
		if req, err = requestOf(e); err == nil {
			result, err = t.Run(ctx, req)
		}
	}
	if err != nil || len(result.Steps) == 0 {
		// Its settings passed service.Load: what is left is a file it names.
		return Check{Level: Fail, Message: "the endpoint cannot be tested: a file it names cannot be used",
			Next: next["SECRET_UNAVAILABLE"]}
	}
	if !result.OK {
		failed := result.Steps[len(result.Steps)-1]
		c := Check{Level: Fail, Message: fmt.Sprintf("%s (%s, %s)", strings.TrimSuffix(failed.Message, "."), failed.Step, failed.Code),
			Next: next[failed.Code]}
		// A delivery writes its file without listing the folder: some partners allow no more. FTP has
		// one answer (550) for a folder that is not there and for one the account may not list.
		if failed.Step == "list" && e.Poll == nil && e.Folder == nil {
			switch {
			case failed.Code == "PERMISSION_DENIED":
				c.Level, c.Message = Warn, "the login works, but the account may not list the folder: a delivery may still work"
			case failed.Code == "FOLDER_MISSING" && e.FTP != nil:
				c.Level, c.Message = Warn, "the login works, but the folder does not exist, or the account may not list it: a delivery works in the second case only"
				c.Next = "ask the partner which it is, or send a file in test"
			}
		}
		return c
	}
	if e.Folder != nil && !writable(e.Folder.Dir) {
		return Check{Level: Fail, Message: "the connectors may not write in the folder", Next: next["PERMISSION_DENIED"]}
	}
	return answered(e, result)
}

// answered is the Check of an endpoint whose test passed, with what to see to all the same.
func answered(e service.Endpoint, result Result) Check {
	reached := make([]string, 0, len(result.Steps))
	var warnings, todo []string
	for _, s := range result.Steps {
		reached = append(reached, s.Step)
		if s.DaysLeft != nil && *s.DaysLeft < int(expiresSoon.Hours()/24) {
			warnings = append(warnings, fmt.Sprintf("the server's certificate expires in %d days", *s.DaysLeft))
			todo = append(todo, "ask who runs the server when it renews it (docs/operations.md#a-certificate-or-a-host-key)")
		}
	}
	if e.IMAP != nil && e.IMAP.Authentication() == email.AuthNone {
		warnings = append(warnings, "the senders of the mailbox are not checked (requireAuthentication: none): From is taken as written")
		todo = append(todo, "set requireAuthentication to dmarc and authServId, unless only a relay you trust writes to it (docs/connectors.md#files-in)")
	}
	if len(warnings) > 0 {
		return Check{Level: Warn, Message: strings.Join(warnings, "; "), Next: strings.Join(todo, "; ")}
	}
	return Check{Level: Pass, Message: fmt.Sprintf("%s answers (%s)", e.Kind, strings.Join(reached, ", "))}
}

// openSecrets opens, in place, the stored secrets that v (a pointer) names for the endpoint id.
func (t *Tester) openSecrets(ctx context.Context, id string, v any) error {
	if len(secret.StoredFields(v)) == 0 {
		return nil
	}
	if t.Opener == nil {
		return errStored
	}
	return secret.OpenStored(v, func(field string) ([]byte, error) { return t.Opener.Open(ctx, id, field) })
}

// requestOf is the connection test of an endpoint of the configuration, with its own settings.
func requestOf(e service.Endpoint) (Request, error) {
	var kind, dir string
	var settings any
	// Only the remote folders are settings of their transport's test: poll.dir of a mailbox is not.
	if e.SFTP != nil || e.FTP != nil {
		switch {
		case e.Poll != nil:
			dir = e.Poll.Dir
		case e.Push != nil:
			dir = e.Push.Dir
		}
	}
	switch {
	case e.SFTP != nil:
		kind, settings = "sftp-remote", e.SFTP
	case e.FTP != nil:
		kind, settings = "ftp-remote", e.FTP
	case e.Folder != nil:
		kind, settings, dir = "local-folder", struct{}{}, e.Folder.Dir
	case e.IMAP != nil:
		kind, settings = "mailbox", struct {
			email.Server
			Mailbox string `json:"mailbox,omitempty"`
		}{e.IMAP.Server, e.IMAP.Mailbox}
	case e.Webhook != nil:
		kind, settings = "http-webhook", map[string]string{"url": e.Webhook.URL}
	default:
		return Request{}, fmt.Errorf("%w: kind %q", ErrBadRequest, e.Kind)
	}
	raw, err := json.Marshal(settings)
	if err != nil {
		return Request{}, err
	}
	if dir != "" {
		// The folder is beside the settings of the transport in the contract of the test.
		fields := map[string]json.RawMessage{}
		if err := json.Unmarshal(raw, &fields); err != nil {
			return Request{}, err
		}
		if fields["dir"], err = json.Marshal(dir); err != nil {
			return Request{}, err
		}
		if raw, err = json.Marshal(fields); err != nil {
			return Request{}, err
		}
	}
	return Request{Kind: kind, Settings: raw, EndpointID: e.ID}, nil
}

// smtp tests a mail relay: the contract of the connection test has no such kind, as the api has
// no endpoint of it. It logs in, and sends nothing.
func (t *Tester) smtp(ctx context.Context, e service.SMTPEndpoint, id string) (Result, error) {
	r := &run{ctx: ctx, start: time.Now()}
	if err := t.openSecrets(ctx, id, &e); err != nil {
		r.secretStep(err)
		return r.result(), nil
	}
	sender, err := email.NewSender(e.SMTPConfig, t.Getenv, nil)
	if err != nil {
		r.secretStep(err)
		return r.result(), nil
	}
	port := e.Port
	if port == 0 {
		port = map[string]int{"": 587, email.TLSStartTLS: 587, email.TLSImplicit: 465, email.TLSNone: 25}[e.TLS]
	}
	conn := r.network(e.Host, port)
	if conn == nil {
		return r.result(), nil
	}
	_ = conn.Close()
	if e.TLS != email.TLSNone {
		pool, err := rootCAs(e.CAFile)
		if err != nil {
			return Result{}, fmt.Errorf("%w: caFile: %v", ErrBadRequest, err)
		}
		proto := certcheck.ProtoSMTPStartTLS
		if e.TLS == email.TLSImplicit {
			proto = certcheck.ProtoTLS
		}
		if !r.tlsStep(certcheck.Target{Protocol: proto, Addr: net.JoinHostPort(e.Host, strconv.Itoa(port)), RootCAs: pool}, time.Now()) {
			return r.result(), nil
		}
	}
	// A relay without a user takes mail without a login: what it refuses then is the session.
	step := "authentication"
	if e.User == "" {
		step = "session"
	}
	r.step(step, func(*Step) string {
		err := sender.Check(ctx)
		var reply *smtp.SMTPError
		switch {
		case err == nil:
			return ""
		case timeoutOr(ctx, "") != "":
			return "TIMEOUT"
		case errors.Is(err, email.ErrLogin):
			return "AUTHENTICATION_FAILED"
		case errors.As(err, &reply):
			return "SESSION_REFUSED"
		}
		return connectFailure(ctx, err)
	})
	return r.result(), nil
}

// checkIntake asks the api who the intake token is, for each environment the connectors record
// files in, and whether it has the endpoints those files come through: a token that expired, was
// revoked or may not act on an environment, and an endpoint the api does not have, take no file in.
func checkIntake(ctx context.Context, cfg *service.Config, getenv func(string) string, timeout time.Duration, now time.Time) []Check {
	if cfg.Intake == nil {
		return nil
	}
	sources := intakeSources(cfg)
	environments := slices.Sorted(maps.Keys(sources))
	client, failure := newIntakeClient(cfg.Intake, getenv, timeout)
	var token *api.ApiToken
	if failure == nil {
		token = &api.ApiToken{}
		failure = client.get(ctx, "/auth/me", token)
	}
	checks := make([]Check, 0, len(environments))
	for _, env := range environments {
		c := failure
		if c == nil {
			c = intakeToken(token, env, now)
		}
		if c.Level != Fail && len(sources[env]) > 0 {
			if missing := client.missingEndpoints(ctx, env, sources[env]); missing != nil {
				c = missing
			}
		}
		found := *c
		found.Name = "intake/" + env
		checks = append(checks, found)
	}
	return checks
}

// intakeSources gives, for each environment the connectors record files in, the endpoints of the
// api those files come through: the endpoints that poll, and those of the SFTP gateway's users.
func intakeSources(cfg *service.Config) map[string][]string {
	sources := map[string][]string{cfg.Intake.Environment: nil}
	add := func(env, name string) {
		if !slices.Contains(sources[env], name) {
			sources[env] = append(sources[env], name)
		}
	}
	for _, e := range cfg.Endpoints {
		if e.Poll != nil {
			add(cfg.EndpointEnvironment(e), e.Name)
		}
	}
	if g := cfg.SFTPGateway; g != nil {
		for user, name := range g.Endpoints {
			add(cfg.GatewayEnvironment(user), name)
		}
		for user, env := range g.Environments {
			if _, named := g.Endpoints[user]; !named && sources[env] == nil {
				sources[env] = nil
			}
		}
	}
	return sources
}

const newToken = "create a token of the role operator for it, put it in the file or variable intake.token names, and restart the connectors " +
	"(docs/operations.md#api-tokens)"

// intakeClient reads the api with the intake token.
type intakeClient struct {
	url, token string
	http       *http.Client
}

// newIntakeClient reads the intake token, or returns the Check that says it cannot be read.
func newIntakeClient(in *service.IntakeConfig, getenv func(string) string, timeout time.Duration) (*intakeClient, *Check) {
	token, err := in.Token.Resolve(getenv)
	if err != nil {
		return nil, &Check{Level: Fail, Message: "the connectors cannot read their intake token", Next: newToken}
	}
	// The token goes to the api alone, wherever an answer points.
	stay := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &intakeClient{url: strings.TrimSuffix(in.URL, "/"), token: string(token),
		http: &http.Client{Timeout: timeout, CheckRedirect: stay}}, nil
}

// maxAnswer bounds what is read of an answer of the api: the endpoints of an environment take
// about a kilobyte each.
const maxAnswer = 16 << 20

// get reads a path of the api into v, or returns the Check that says why it cannot.
func (c *intakeClient) get(ctx context.Context, path string, v any) *Check {
	const look = "docker compose ps api; docker compose logs --tail 50 api"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url+path, nil)
	if err != nil {
		return &Check{Level: Fail, Message: "intake.url is not the address of an api", Next: "set it to http://api:8080 (docs/connectors.md#configuration)"}
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	resp, err := c.http.Do(req)
	if err != nil {
		return &Check{Level: Fail, Message: "the api does not answer the connectors", Next: look}
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return &Check{Level: Fail, Message: "the api refuses the intake token: it expired or was revoked, and no file is taken in", Next: newToken}
	case resp.StatusCode != http.StatusOK:
		return &Check{Level: Fail, Message: fmt.Sprintf("the api answers %d to the connectors", resp.StatusCode), Next: look}
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswer)).Decode(v); err != nil {
		return &Check{Level: Fail, Message: "the api's answer to the connectors cannot be read", Next: look}
	}
	return nil
}

// missingEndpoints is the Check of the endpoints of names that the api does not have in env, or
// nil: the api refuses the files that come through them.
func (c *intakeClient) missingEndpoints(ctx context.Context, env string, names []string) *Check {
	var list struct {
		Items []struct {
			Name string `json:"name"`
		} `json:"items"`
	}
	if failure := c.get(ctx, "/environments/"+url.PathEscape(env)+"/endpoints", &list); failure != nil {
		return failure
	}
	known := make(map[string]bool, len(list.Items))
	for _, e := range list.Items {
		known[e.Name] = true
	}
	missing := slices.DeleteFunc(slices.Sorted(slices.Values(names)), func(name string) bool { return known[name] })
	if len(missing) == 0 {
		return nil
	}
	return &Check{Level: Fail, Message: "the api has no endpoint of these names in " + env + ", and refuses their files: " + strings.Join(missing, ", "),
		Next: "create them there under the same names (the console, Endpoints), or correct the names in connectors.json (docs/connectors.md#endpoints)"}
}

// intakeToken says whether the token records files in env, and for how long.
func intakeToken(token *api.ApiToken, env string, now time.Time) *Check {
	if token.Role == api.RoleViewer {
		return &Check{Level: Fail, Message: "the intake token is a viewer's: it may not record a file", Next: newToken}
	}
	if !slices.ContainsFunc(token.Environments, func(e api.ApiTokenEnvironments) bool { return string(e) == env }) {
		return &Check{Level: Fail, Message: "the intake token may not act on " + env + ", where endpoints record their files", Next: newToken}
	}
	ends := token.ExpiresAt
	if token.RetiresAt != nil && (ends == nil || token.RetiresAt.Before(*ends)) {
		ends = token.RetiresAt
	}
	if ends != nil && ends.Sub(now) < expiresSoon {
		return &Check{Level: Warn, Message: "the intake token stops working on " + ends.UTC().Format(time.DateOnly), Next: "rotate it before (docs/operations.md#api-tokens)"}
	}
	return &Check{Level: Pass, Message: "the api takes the connectors' token"}
}
