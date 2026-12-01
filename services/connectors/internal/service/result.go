package service

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/dropfolder"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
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
	errInvalidJob      = errors.New("invalid transport.deliver job")
)

// resultError is the error of a failed delivery as the worker sees it: a code and a
// generic text. It never carries data from the file or the partner's answer, which stay
// in the debug logs.
type resultError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type resultPayload struct {
	MessageID  string       `json:"messageId"`
	DeliveryID string       `json:"deliveryId"`
	Outcome    string       `json:"outcome"` // delivered or failed
	At         string       `json:"at"`
	Attempt    int          `json:"attempt"`
	Error      *resultError `json:"error,omitempty"`
}

// classify turns a delivery error into the code and generic text of the result.
func classify(err error) *resultError {
	var status webhook.StatusError
	switch {
	case errors.Is(err, jobs.ErrPoison):
		return &resultError{"worker_stopped", "The delivery stopped its worker on every attempt."}
	case errors.Is(err, errUnknownEndpoint):
		return &resultError{"unknown_endpoint", "No destination endpoint has the name the job gives."}
	case errors.Is(err, errInvalidJob):
		return &resultError{"invalid_job", "The delivery job is not a valid transport.deliver v1 job."}
	case errors.Is(err, archive.ErrNotFound), errors.Is(err, archive.ErrCorrupted):
		return &resultError{"file_unavailable", "The file is missing from the archive or damaged."}
	case errors.Is(err, remote.ErrConflict), errors.Is(err, dropfolder.ErrExists):
		return &resultError{"conflict", "A different file already exists under that name at the destination."}
	case errors.As(err, &status):
		return &resultError{"rejected", "The destination refused the file."}
	case retry.IsPermanent(err):
		return &resultError{"rejected", "The destination refused the delivery."}
	default:
		return &resultError{"unreachable", "The destination could not be reached after several attempts."}
	}
}

// result builds the transport.result job that ends a transport.deliver job.
func (s *Service) result(job jobs.ClaimedJob, err error) []jobs.Outgoing {
	env, d, decodeErr := decode(job.Message)
	if decodeErr != nil || d.DeliveryID == "" {
		s.log.Warn("no result for a job that names no delivery", "queue", job.Queue, "id", job.ID)
		return nil
	}
	p := resultPayload{MessageID: env.MessageID, DeliveryID: d.DeliveryID, Outcome: "delivered",
		At: s.now().UTC().Format(time.RFC3339Nano), Attempt: job.Attempt}
	if err != nil {
		p.Outcome, p.Error = "failed", classify(err)
		s.log.Debug("delivery failed", "deliveryId", d.DeliveryID, "code", p.Error.Code, "error", err)
	}
	var payload map[string]any
	raw, _ := json.Marshal(p)
	_ = json.Unmarshal(raw, &payload)
	msg, marshalErr := json.Marshal(map[string]any{
		"type": ResultJobType, "version": ResultJobVersion, "messageId": env.MessageID,
		"correlationId": env.CorrelationID, "environment": env.Environment, "traceparent": env.Traceparent,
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
