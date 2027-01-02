package obs

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

type codedError struct{}

func (codedError) Error() string { return "price 12.50 is not a number in line 3" }
func (codedError) Code() string  { return "INVALID_PRICE" }

func TestLogLinesStartWithTheStandardFieldsAndHideErrorTexts(t *testing.T) {
	var buf bytes.Buffer
	log := NewLogger("connectors", &buf, slog.LevelInfo)
	err := fmt.Errorf("deliver: %w", codedError{})
	LogError(t.Context(), log.With(WorkFields(NewTrace(), "0b0a5f5e-5d0c-4f43-9d52-4a3f0d9d7a11", "bad\nid")...), "delivery failed", err, "endpoint", "acme")
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 1 { // the details are at debug level, not written at info
		t.Fatalf("lines %q", lines)
	}
	line := lines[0]
	if !strings.HasPrefix(line, `{"time":`) || !strings.Contains(line, `"level":"error","msg":"delivery failed","service":"connectors","traceId":`) {
		t.Fatalf("line %s", line)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(line), &m); err != nil {
		t.Fatal(err)
	}
	if m["errorName"] != "obs.codedError" || m["errorCode"] != "INVALID_PRICE" || m["messageId"] == nil || m["correlationId"] != nil {
		t.Fatalf("fields %v", m)
	}
	if strings.Contains(line, "is not a number") { // not the price: the time of the line may hold 12.50 too
		t.Fatalf("the error's text reached an error line: %s", line)
	}

	buf.Reset()
	LogError(t.Context(), NewLogger("connectors", &buf, slog.LevelDebug), "delivery failed", err)
	if !strings.Contains(buf.String(), `"level":"debug"`) || !strings.Contains(buf.String(), `"errorDetails":"deliver: price 12.50`) {
		t.Fatalf("debug details missing: %s", buf.String())
	}
	if f := ErrorFields(errors.Join(errors.New("a"), errors.New("b"))); f[1] != "errors.errorString" {
		t.Fatalf("joined: %v", f)
	}
}

func TestTraceparent(t *testing.T) {
	tr, ok := ParseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa1c3d02e7-01")
	if !ok || tr.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || tr.SpanID != "00f067aa1c3d02e7" {
		t.Fatalf("%+v %v", tr, ok)
	}
	child := tr.Child()
	if child.TraceID != tr.TraceID || child.SpanID == tr.SpanID {
		t.Fatalf("child %+v", child)
	}
	if back, ok := ParseTraceparent(child.Traceparent()); !ok || back != child {
		t.Fatalf("round trip %+v", back)
	}
	for _, bad := range []string{"", "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa1c3d02e7-01",
		"00-00000000000000000000000000000000-00f067aa1c3d02e7-01", "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa1c3d02e7-01"} {
		if _, ok := ParseTraceparent(bad); ok {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestMetricsRenderAndCapTheirSeries(t *testing.T) {
	r := NewRegistry()
	c := r.Counter("libredi_jobs_total", "Jobs", "queue", "outcome")
	h := r.Histogram("libredi_job_duration_seconds", "Time", "queue")
	c.Inc("deliver", "succeeded")
	c.Add(2, "deliver", "retried")
	h.Observe(0.2, "deliver")
	h.Observe(3, "deliver")
	for i := range MostSeries + 5 {
		c.Inc("q"+strconv.Itoa(i), "succeeded")
	}
	out := r.Render()
	for _, want := range []string{
		"# TYPE libredi_jobs_total counter",
		`libredi_jobs_total{queue="deliver",outcome="retried"} 2`,
		`libredi_job_duration_seconds_bucket{queue="deliver",le="0.25"} 1`,
		`libredi_job_duration_seconds_bucket{queue="deliver",le="5"} 2`,
		`libredi_job_duration_seconds_bucket{queue="deliver",le="+Inf"} 2`,
		`libredi_job_duration_seconds_sum{queue="deliver"} 3.2`,
		`libredi_metric_series_dropped_total{metric="libredi_jobs_total"} 7`,
		"process_uptime_seconds ",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q", want)
		}
	}
	g := r.Gauge("libredi_queue_depth", "Depth", "queue")
	g.Set(4, `a"b`)
	if !strings.Contains(r.Render(), `libredi_queue_depth{queue="a\"b"} 4`) {
		t.Error("label not escaped")
	}
	w := httptest.NewRecorder()
	r.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/metrics", nil))
	if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/plain; version=0.0.4") {
		t.Fatalf("handler: %d %s", w.Code, w.Header())
	}
	w = httptest.NewRecorder()
	r.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/other", nil))
	if w.Code != 404 {
		t.Fatalf("other path: %d", w.Code)
	}
}

func TestEnvironmentSettings(t *testing.T) {
	env := func(v map[string]string) func(string) string { return func(k string) string { return v[k] } }
	if _, err := LevelFromEnv(env(map[string]string{"LOG_LEVEL": "loud"})); err == nil {
		t.Error("bad LOG_LEVEL accepted")
	}
	if l, err := LevelFromEnv(env(nil)); err != nil || l != slog.LevelInfo {
		t.Error("default level")
	}
	if _, err := MetricsPort(env(map[string]string{"METRICS_PORT": "0"})); err == nil {
		t.Error("METRICS_PORT 0 accepted")
	}
	if p, err := MetricsPort(env(map[string]string{"METRICS_PORT": "9464"})); err != nil || p != 9464 {
		t.Error("METRICS_PORT")
	}
}

// net/http logs by itself what a server sends that nobody asked for: a partner's data, which a line
// at warn never quotes.
func TestALineOfALibraryNeverQuotesAPartner(t *testing.T) {
	logged := func(level slog.Level, format string, args ...any) string {
		var buf bytes.Buffer
		log.New(LibraryLog(NewLogger("connectors", &buf, level)), "", log.Lshortfile).Printf(format, args...)
		return buf.String()
	}
	const unasked = "Unsolicited response received on idle HTTP channel starting with %q; err=%v"
	got := logged(slog.LevelInfo, unasked, "ORDER 4711", nil)
	if !strings.Contains(got, `"level":"warn"`) || !strings.Contains(got, `"at":"obs_test.go:`) || strings.Contains(got, "4711") || strings.Count(got, "\n") != 1 {
		t.Errorf("logged %s", got)
	}
	if got := logged(slog.LevelDebug, unasked, "ORDER 4711", nil); !strings.Contains(got, "4711") {
		t.Errorf("the debug log does not hold the text: %s", got)
	}
	// What the system says of our own port is for the operator.
	if got := logged(slog.LevelInfo, "http: Accept error: %v; retrying in %v", "accept4: too many open files", "5ms"); !strings.Contains(got, "too many open files") {
		t.Errorf("logged %s", got)
	}
}

func TestAtMostKeepsMoreLabelSetsThanTheDefault(t *testing.T) {
	r := NewRegistry()
	g := r.Gauge("libredi_connector_endpoint_disabled", "Off", "endpoint").AtMost(MostSeries + 2)
	for i := range MostSeries + 3 {
		g.Set(0, "e"+strconv.Itoa(i))
	}
	if g.Dropped() != 1 {
		t.Fatalf("%d dropped, want 1", g.Dropped())
	}
}

// Two consumers count on one metric: registered twice with the same words, it is one; with others, it
// is a mistake that the start tells.
func TestAMetricIsRegisteredOnce(t *testing.T) {
	r := NewRegistry()
	first := r.HistogramIn(WaitBuckets, "a_seconds", "How long a thing waits.", "queue")
	first.Observe(400, "q")
	if again := r.HistogramIn(WaitBuckets, "a_seconds", "How long a thing waits.", "queue"); again != first {
		t.Error("another metric of the same name")
	}
	out := r.Render()
	for _, want := range []string{"# HELP a_seconds How long a thing waits.\n# TYPE a_seconds histogram\n",
		`a_seconds_bucket{queue="q",le="300"} 0`, `a_seconds_bucket{queue="q",le="900"} 1`, "# TYPE process_cpu_seconds_total counter\n"} {
		if strings.Count(out, want) != 1 {
			t.Errorf("%d times %q in\n%s", strings.Count(out, want), want, out)
		}
	}
	read := func() float64 { return 1 }
	r.GaugeFunc("c", "A gauge that is read.", "of", "one", read)
	for name, register := range map[string]func(){
		"another help":         func() { r.HistogramIn(WaitBuckets, "a_seconds", "Something else.", "queue") },
		"other labels":         func() { r.HistogramIn(WaitBuckets, "a_seconds", "How long a thing waits.", "type") },
		"other buckets":        func() { r.Histogram("a_seconds", "How long a thing waits.", "queue") },
		"another type":         func() { r.Gauge("a_seconds", "How long a thing waits.", "queue") },
		"a second reader":      func() { r.GaugeFunc("c", "A gauge that is read.", "of", "two", read) },
		"buckets that go down": func() { r.HistogramIn([]float64{1, 1}, "b_seconds", "How long another waits.") },
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: no panic", name)
				}
			}()
			register()
		}()
	}
}
