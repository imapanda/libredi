package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/circuit"
	"github.com/imapanda/libredi/services/connectors/internal/intake"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
)

// newIntake is the client of the api's intake by reference, POST /messages/archived, shared
// by the pollers and the SFTP gateway hook (internal/intake).
// answered, when not nil, is told of each of its answers.
func newIntake(c *IntakeConfig, getenv func(string) string, api *circuit.Circuit, answered func(intake.File, error)) (*intake.Client, error) {
	token, err := c.Token.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	return intake.New(intake.Options{URL: c.URL, Token: string(token), Environment: c.Environment, Circuit: api, Answered: answered})
}

// intakeFailures is how many failures of the api in a row stop the calls for a while: a few files,
// each tried up to three times, so that a replica that restarts does not.
const intakeFailures = 10

// apiCircuit leaves the api alone while it keeps failing: without it, each source would wait for the
// time limit of the api at each of its files. It says so in the log and in the metrics.
func apiCircuit(log *slog.Logger, metrics *obs.Registry) *circuit.Circuit {
	o := circuit.Options{Dependency: "api", Failures: intakeFailures, Changed: func(openFor time.Duration) {
		if openFor == 0 {
			log.Info("the api answers again")
			return
		}
		log.Warn("the api keeps failing: it is not called for a while", "openMs", openFor.Milliseconds())
	}}
	if metrics != nil {
		// Also those that the next time of the call makes good, which nothing else shows.
		failures := metrics.Counter("libredi_dependency_failures_total", "Calls to a dependency that it failed (no answer, or an answer that says it is in trouble), by dependency.", "dependency")
		failures.Add(0, "api")
		o.Failed = func() { failures.Inc("api") }
	}
	c := circuit.New(o)
	if metrics != nil {
		metrics.GaugeFunc("libredi_circuit_open", "1 while the calls to a dependency that keeps failing are refused, 0 otherwise, by dependency.",
			"dependency", "api", func() float64 {
				if c.Refusing() {
					return 1
				}
				return 0
			})
	}
	return c
}

// receivedFile is a file a source endpoint took, already in the shared archive.
type receivedFile struct {
	remoteName string
	// origin tells this file from the same one sent again, and is the same each time the source
	// offers the file: the time it was written (writtenAt), or the mail that carried it.
	origin string
	ref    archive.Ref
	size   int64
}

// writtenAt is the origin of a file of a folder or a server: its modification time there.
func writtenAt(t time.Time) string { return "file:" + t.UTC().Format(time.RFC3339Nano) }

// key is the idempotency key of the file: the endpoint, its name, its origin and its content. A
// file received again (a poll that crashed before removing it) gives the same message; the same
// file sent again is another message, which the api records as a duplicate of the first (#579).
// The fields are hashed, each with its length: a name is the partner's, and a key has few
// characters to write it with.
func (f receivedFile) key(endpoint string) string {
	h := sha256.New()
	for _, field := range []string{f.remoteName, f.origin, string(f.ref)} {
		_, _ = fmt.Fprintf(h, "%d:%s;", len(field), field)
	}
	return "connectors:" + endpoint + ":" + hex.EncodeToString(h.Sum(nil))
}

// receive records a file received at an endpoint as a message, in the endpoint's environment.
// The file is already in the shared archive, so only its reference travels. The api keeps
// idempotency keys per environment (the
// unique index of api.messages is on environment_id and idempotency_key): the same bytes at
// endpoints of one name in both environments give a message in each. Its error is classified
// (intake.Classify).
func receive(ctx context.Context, in *intake.Client, environment, endpoint, partner string, f receivedFile) (intake.Recorded, error) {
	recorded, err := in.Record(ctx, intake.File{
		Ref: f.ref, Size: f.size, IdempotencyKey: f.key(endpoint),
		EndpointID: endpoint, RemoteName: f.remoteName, PartnerID: partner, Environment: environment,
	})
	return recorded, intake.Classify(err)
}
