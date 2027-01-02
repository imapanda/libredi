package service

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/guard"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
	"github.com/imapanda/libredi/services/connectors/internal/webhook"
)

// The result of every delivery goes to the worker, which moves the message to delivered
// or failed (ADR 10, section 3).
const (
	ResultJobType    = "transport.result"
	ResultJobVersion = 1
	ResultQueue      = "worker_events"
)

var (
	errUnknownEndpoint = errors.New("no destination endpoint has this name")
	// errWrongEnvironment: an endpoint has the name, in another environment only (#437).
	errWrongEnvironment = errors.New("the destination endpoint is not of the job's environment")
	errInvalidJob       = errors.New("invalid transport.deliver job")
)

// resultError is the error of a failed delivery as the worker sees it: a code and a
// generic text. It never carries data from the file or the partner's answer, which stay
// in the debug logs.
type resultError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// resultPayload is contracts/jobs/transport-result.schema.json. The message is named by
// the envelope; deliveryId is the id of the transport.deliver job in its queue, the same
// in every result of that delivery.
type resultPayload struct {
	DeliveryID    string       `json:"deliveryId"`
	ArchiveSha256 string       `json:"archiveSha256"`
	Outcome       string       `json:"outcome"` // delivered or failed
	At            string       `json:"at"`
	Attempt       int          `json:"attempt"`
	Error         *resultError `json:"error,omitempty"`
}

// classify turns a delivery error into the code and generic text of the result.
func classify(err error) *resultError {
	var status webhook.StatusError
	var bug *guard.Panic
	switch {
	case errors.Is(err, jobs.ErrPoison):
		return &resultError{"WORKER_STOPPED", "The delivery stopped its worker on every attempt."}
	case errors.Is(err, email.ErrUnconfirmed), errors.Is(err, jobs.ErrInterrupted):
		return &resultError{"UNCONFIRMED", "The mail server did not say whether it took the mail: it may have been sent. Ask the recipient before you send it again."}
	case errors.As(err, &bug):
		return &resultError{"WORKER_STOPPED", "The delivery met a bug of the connectors on every attempt: their log says where."}
	case errors.Is(err, errUnknownEndpoint):
		return &resultError{"UNKNOWN_ENDPOINT", "No destination endpoint has the name the job gives."}
	case errors.Is(err, errWrongEnvironment):
		return &resultError{"WRONG_ENVIRONMENT", "The destination endpoint the job names serves another environment: the file is not sent there."}
	case errors.Is(err, errInvalidJob):
		return &resultError{"INVALID_JOB", "The delivery job is not a valid transport.deliver v1 job."}
	case errors.Is(err, archive.ErrNotFound), errors.Is(err, archive.ErrCorrupted):
		return &resultError{"FILE_UNAVAILABLE", "The file is missing from the archive or damaged."}
	case errors.Is(err, archive.ErrUnavailable):
		return &resultError{"ARCHIVE_UNAVAILABLE", "The archive did not answer after several attempts."}
	case errors.Is(err, egress.ErrForbidden):
		return &resultError{"DESTINATION_FORBIDDEN", "The destination is not allowed for outbound connections."}
	case errors.Is(err, email.ErrNotText):
		return &resultError{"NOT_TEXT", "The endpoint sends the file as the text of a mail, and the file is not UTF-8 text of at most 256 KiB."}
	case errors.Is(err, email.ErrMailTooLarge):
		return &resultError{"TOO_LARGE", "The mail is larger than the mail server takes."}
	case errors.Is(err, email.ErrLogin):
		return &resultError{"AUTHENTICATION_FAILED", "The mail server refused the login."}
	case errors.Is(err, remote.ErrConflict), errors.Is(err, dropfolder.ErrExists):
		return &resultError{"CONFLICT", "A different file already exists under that name at the destination."}
	case errors.As(err, &status):
		return &resultError{"REJECTED", "The destination refused the file."}
	case retry.IsPermanent(err):
		return &resultError{"REJECTED", "The destination refused the delivery."}
	default:
		return &resultError{"UNREACHABLE", "The destination could not be reached after several attempts."}
	}
}

// result builds the transport.result job that ends a transport.deliver job.
func (s *Service) result(job jobs.ClaimedJob, err error) []jobs.Outgoing {
	if deliverSchemas.CheckEnvelope(job.Message) != nil {
		// An envelope that breaks its schema names nothing the worker can trust (#401): the dead
		// letter says why, and no result is sent on its word.
		s.log.Warn("no result for a job whose envelope is not valid", "queue", job.Queue, "id", job.ID)
		return nil
	}
	env, d, _ := decode(job.Message)
	if env.MessageID == nil || *env.MessageID == "" || !archive.Ref(d.Ref).Valid() {
		// Without the message or the file there is nothing the worker could apply.
		s.log.Warn("no result for a job that names no message or file", "queue", job.Queue, "id", job.ID)
		return nil
	}
	p := resultPayload{DeliveryID: job.ID, ArchiveSha256: d.Ref, Outcome: "delivered",
		At: s.now().UTC().Format(time.RFC3339Nano), Attempt: job.Attempt}
	if err != nil {
		p.Outcome, p.Error = "failed", classify(err)
		s.log.Debug("delivery failed", append([]any{"deliveryId", job.ID, "code", p.Error.Code}, obs.ErrorDetails(err)...)...)
	}
	var payload map[string]any
	raw, _ := json.Marshal(p)
	_ = json.Unmarshal(raw, &payload)
	// The result continues the trace of the delivery job, as a span of its own.
	trace := obs.NewTrace()
	if env.Traceparent != nil {
		if parent, ok := obs.ParseTraceparent(*env.Traceparent); ok {
			trace = parent.Child()
		}
	}
	msg, marshalErr := json.Marshal(map[string]any{
		"type": ResultJobType, "version": ResultJobVersion, "messageId": *env.MessageID,
		"correlationId": env.CorrelationID, "environment": env.Environment, "traceparent": trace.Traceparent(),
		"enqueuedAt": p.At, "payload": payload,
	})
	if marshalErr != nil {
		return nil
	}
	return []jobs.Outgoing{{Queue: ResultQueue, Message: omitNulls(msg)}}
}

// omitNulls drops the null top-level properties (absent correlationId or traceparent),
// which the envelope schema does not allow.
func omitNulls(msg []byte) []byte {
	var m map[string]any
	if json.Unmarshal(msg, &m) != nil {
		return msg
	}
	for k, v := range m {
		if v == nil {
			delete(m, k)
		}
	}
	out, err := json.Marshal(m)
	if err != nil {
		return msg
	}
	return out
}
