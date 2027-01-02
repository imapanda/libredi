// Package obs gives the connectors service the logs, trace context and metrics of the
// TypeScript services (docs/observability.md, @libredi/service-kit): JSON lines with time,
// level, msg and service first, trace and message ids from the job or request, errors
// logged by their kind only, and Prometheus metrics on a port of their own.
package obs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"reflect"
	"regexp"
	"strings"
)

// LevelFromEnv reads LOG_LEVEL: debug, info (default), warn or error.
func LevelFromEnv(getenv func(string) string) (slog.Level, error) {
	switch v := getenv("LOG_LEVEL"); v {
	case "", "info":
		return slog.LevelInfo, nil
	case "debug":
		return slog.LevelDebug, nil
	case "warn":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	default:
		return 0, fmt.Errorf("LOG_LEVEL must be debug, info, warn or error, got %q", v)
	}
}

// NewLogger writes one JSON object per line: time, level (lower case), msg, service, then
// the ids of the work and the fields of the call.
func NewLogger(service string, w io.Writer, level slog.Level) *slog.Logger {
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{Level: level, ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
		if len(groups) == 0 && a.Key == slog.LevelKey {
			return slog.String(slog.LevelKey, strings.ToLower(a.Value.String()))
		}
		return a
	}})
	return slog.New(h).With("service", service)
}

// Coder is an error that has a stable code, such as a delivery's result code.
type Coder interface{ Code() string }

// ErrorFields says what kind of error happened, never its text: an error's text can quote
// a partner's file or answer. errorName is the Go type of the innermost error that is
// not a plain wrapper; errorCode comes from an error that has one, and errorAt, the line of our
// code, from a bug (guard.Panic).
func ErrorFields(err error) []any {
	if err == nil {
		return nil
	}
	fields := []any{"errorName", errorName(err)}
	var c Coder
	if errors.As(err, &c) && c.Code() != "" {
		fields = append(fields, "errorCode", c.Code())
	}
	var bug interface{ At() string }
	if errors.As(err, &bug) {
		fields = append(fields, "errorAt", bug.At())
	}
	return fields
}

// ErrorDetails is the text of an error, for a debug line only: operators turn it on to
// find a bug, and treat such logs as customer data.
func ErrorDetails(err error) []any {
	if err == nil {
		return nil
	}
	fields := []any{"errorName", errorName(err), "errorDetails", err.Error()}
	var bug interface{ Stack() string }
	if errors.As(err, &bug) {
		fields = append(fields, "errorStack", bug.Stack())
	}
	return fields
}

// LibraryLog is where the standard library writes the lines it logs by itself (package log, with
// log.Lshortfile). A line of ours says which of its lines wrote one; the text is for a debug line
// only, like an error's: net/http writes there what a server sent that nobody had asked for, 4 KiB of
// it. The text of a listener that cannot accept is the system's, and is kept.
func LibraryLog(log *slog.Logger) io.Writer { return libraryLog{log} }

type libraryLog struct{ log *slog.Logger }

// Write implements io.Writer: package log gives it one line at a time.
func (l libraryLog) Write(line []byte) (int, error) {
	at, text, _ := strings.Cut(strings.TrimSpace(string(line)), ": ")
	fields := []any{"at", at}
	if strings.HasPrefix(text, "http: Accept error: ") {
		fields = append(fields, "text", text)
	}
	l.log.Warn("a library logged a line of its own", fields...)
	l.log.Debug("a library logged a line of its own", "at", at, "text", text)
	return len(line), nil
}

// wrappers are the error types that only wrap another: the name is the one they wrap.
var wrappers = map[string]bool{
	"*fmt.wrapError": true, "*fmt.wrapErrors": true, "*errors.joinError": true,
	"retry.permanent": true, "retry.laterError": true, "retry.unmarked": true,
}

func errorName(err error) string {
	for {
		t := reflect.TypeOf(err)
		name := t.String()
		if !wrappers[name] {
			return strings.TrimPrefix(name, "*")
		}
		next := errors.Unwrap(err)
		if next == nil {
			if u, ok := err.(interface{ Unwrap() []error }); ok && len(u.Unwrap()) > 0 {
				next = u.Unwrap()[0]
			}
		}
		if next == nil {
			return strings.TrimPrefix(name, "*")
		}
		err = next
	}
}

// LogError logs msg at error level with the kind of err, and its text at debug level.
func LogError(ctx context.Context, log *slog.Logger, msg string, err error, fields ...any) {
	log.ErrorContext(ctx, msg, append(fields, ErrorFields(err)...)...)
	log.DebugContext(ctx, msg, append(fields, ErrorDetails(err)...)...)
}

// LogWarn is LogError at warn level.
func LogWarn(ctx context.Context, log *slog.Logger, msg string, err error, fields ...any) {
	log.WarnContext(ctx, msg, append(fields, ErrorFields(err)...)...)
	log.DebugContext(ctx, msg, append(fields, ErrorDetails(err)...)...)
}

var (
	traceparentRe = regexp.MustCompile(`^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$`)
	// An id a caller sends is kept only if it is a UUID or a short token, so that nothing
	// a caller sends can write a line of its own into a log.
	safeID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
)

// Trace is the W3C trace context of a piece of work.
type Trace struct {
	TraceID, SpanID string
}

// ParseTraceparent reads a W3C traceparent header; ok is false when it is absent, of an
// unknown version, or all zeros.
func ParseTraceparent(s string) (Trace, bool) {
	m := traceparentRe.FindStringSubmatch(s)
	if m == nil || m[1] == strings.Repeat("0", 32) || m[2] == strings.Repeat("0", 16) {
		return Trace{}, false
	}
	return Trace{TraceID: m[1], SpanID: m[2]}, true
}

// NewTrace starts a trace, for work that comes from outside without one (a file found on
// a partner's server).
func NewTrace() Trace {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return Trace{TraceID: hex.EncodeToString(b[:16]), SpanID: hex.EncodeToString(b[16:])}
}

// Child is a new span in the same trace.
func (t Trace) Child() Trace {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return Trace{TraceID: t.TraceID, SpanID: hex.EncodeToString(b)}
}

// Traceparent renders the trace as a W3C traceparent header, sampled.
func (t Trace) Traceparent() string { return "00-" + t.TraceID + "-" + t.SpanID + "-01" }

// WorkFields are the log fields of a piece of work: its trace and the message it is about.
// Ids that are not safe tokens are dropped.
func WorkFields(t Trace, messageID, correlationID string) []any {
	var f []any
	if t.TraceID != "" {
		f = append(f, "traceId", t.TraceID, "spanId", t.SpanID)
	}
	if safeID.MatchString(messageID) {
		f = append(f, "messageId", messageID)
	}
	if safeID.MatchString(correlationID) {
		f = append(f, "correlationId", correlationID)
	}
	return f
}

type loggerKey struct{}

// WithLogger puts a logger with the fields of the work in ctx.
func WithLogger(ctx context.Context, log *slog.Logger) context.Context {
	return context.WithValue(ctx, loggerKey{}, log)
}

// Logger returns the logger of the work in ctx, or fallback.
func Logger(ctx context.Context, fallback *slog.Logger) *slog.Logger {
	if l, ok := ctx.Value(loggerKey{}).(*slog.Logger); ok {
		return l
	}
	return fallback
}

type traceKey struct{}

// WithTrace puts the trace of the work in ctx.
func WithTrace(ctx context.Context, t Trace) context.Context {
	return context.WithValue(ctx, traceKey{}, t)
}

// TraceFrom returns the trace of the work in ctx.
func TraceFrom(ctx context.Context) (Trace, bool) {
	t, ok := ctx.Value(traceKey{}).(Trace)
	return t, ok
}
