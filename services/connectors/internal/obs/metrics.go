package obs

import (
	"fmt"
	"math"
	"net/http"
	"os"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// MostSeries caps the label sets of one metric: a label made of an id by mistake cannot
// fill the memory. Later sets are dropped and counted.
const MostSeries = 1000

// DefaultBuckets are the histogram buckets of @libredi/service-kit, in seconds.
var DefaultBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}

// Registry holds metrics and renders them in the Prometheus text format.
type Registry struct {
	mu      sync.Mutex
	metrics []*Metric
	started time.Time
}

// NewRegistry returns a registry with the process metrics.
func NewRegistry() *Registry { return &Registry{started: time.Now()} }

// Metric is a counter, gauge or histogram with fixed label names.
type Metric struct {
	name, help, kind string
	labels           []string
	buckets          []float64

	collect func() // sets the values before each rendering, when they are read rather than told

	mu      sync.Mutex
	most    int // label sets kept; MostSeries unless AtMost says otherwise
	series  map[string]*series
	dropped int
}

type series struct {
	labels []string
	value  float64   // counter, gauge
	counts []float64 // histogram, per bucket
	sum    float64
	count  float64
}

func (r *Registry) add(name, help, kind string, labels []string, buckets []float64) *Metric {
	return r.register(&Metric{name: name, help: help, kind: kind, labels: labels, buckets: buckets, most: MostSeries, series: map[string]*series{}})
}

func (r *Registry) register(m *Metric) *Metric {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.metrics = append(r.metrics, m)
	return m
}

// Counter adds a counter.
func (r *Registry) Counter(name, help string, labels ...string) *Metric {
	return r.add(name, help, "counter", labels, nil)
}

// Gauge adds a gauge.
func (r *Registry) Gauge(name, help string, labels ...string) *Metric {
	return r.add(name, help, "gauge", labels, nil)
}

// GaugeFunc adds a gauge without labels of its own but label and its value, whose value is read each
// time the metrics are.
func (r *Registry) GaugeFunc(name, help, label, value string, read func() float64) {
	m := &Metric{name: name, help: help, kind: "gauge", labels: []string{label}, most: MostSeries, series: map[string]*series{}}
	m.collect = func() { m.Set(read(), value) }
	r.register(m)
}

// Histogram adds a histogram with DefaultBuckets.
func (r *Registry) Histogram(name, help string, labels ...string) *Metric {
	return r.add(name, help, "histogram", labels, DefaultBuckets)
}

// AtMost sets how many label sets the metric keeps, for labels whose values are known at start (the
// endpoints of a configuration) and may be more than MostSeries.
func (m *Metric) AtMost(n int) *Metric {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.most = n
	return m
}

func (m *Metric) get(values []string) *series {
	if len(values) != len(m.labels) {
		panic(fmt.Sprintf("metric %s: %d label values for %d labels", m.name, len(values), len(m.labels)))
	}
	key := strings.Join(values, "\xff")
	s, ok := m.series[key]
	if !ok {
		if len(m.series) >= m.most {
			m.dropped++
			return nil
		}
		s = &series{labels: slices.Clone(values), counts: make([]float64, len(m.buckets))}
		m.series[key] = s
	}
	return s
}

// Add adds v to a counter or gauge.
func (m *Metric) Add(v float64, labelValues ...string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.get(labelValues); s != nil {
		s.value += v
	}
}

// Forget removes every series of the metric: another replica has the figures now.
func (m *Metric) Forget() {
	m.mu.Lock()
	defer m.mu.Unlock()
	clear(m.series)
}

// Inc adds 1.
func (m *Metric) Inc(labelValues ...string) { m.Add(1, labelValues...) }

// Set sets a gauge.
func (m *Metric) Set(v float64, labelValues ...string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.get(labelValues); s != nil {
		s.value = v
	}
}

// Delete forgets a series: what it measured is gone, and a figure that stays would be taken for its.
func (m *Metric) Delete(labelValues ...string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.series, strings.Join(labelValues, "\xff"))
}

// Observe records a value in a histogram.
func (m *Metric) Observe(v float64, labelValues ...string) {
	if math.IsNaN(v) {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.get(labelValues)
	if s == nil {
		return
	}
	for i, bound := range m.buckets {
		if v <= bound {
			s.counts[i]++
		}
	}
	s.sum += v
	s.count++
}

// Dropped returns how many label sets were dropped over MostSeries.
func (m *Metric) Dropped() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dropped
}

func escape(v string) string {
	return strings.NewReplacer(`\`, `\\`, "\n", `\n`, `"`, `\"`).Replace(v)
}

func labelText(names, values []string, extra ...string) string {
	var parts []string
	for i, n := range names {
		parts = append(parts, n+`="`+escape(values[i])+`"`)
	}
	for i := 0; i+1 < len(extra); i += 2 {
		parts = append(parts, extra[i]+`="`+extra[i+1]+`"`)
	}
	if len(parts) == 0 {
		return ""
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func num(v float64) string {
	if math.IsInf(v, 1) {
		return "+Inf"
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}

func (m *Metric) render(b *strings.Builder) {
	m.mu.Lock()
	defer m.mu.Unlock()
	fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s %s\n", m.name, m.help, m.name, m.kind)
	keys := make([]string, 0, len(m.series))
	for k := range m.series {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		s := m.series[k]
		if m.kind != "histogram" {
			fmt.Fprintf(b, "%s%s %s\n", m.name, labelText(m.labels, s.labels), num(s.value))
			continue
		}
		for i, bound := range m.buckets {
			fmt.Fprintf(b, "%s_bucket%s %s\n", m.name, labelText(m.labels, s.labels, "le", num(bound)), num(s.counts[i]))
		}
		fmt.Fprintf(b, "%s_bucket%s %s\n", m.name, labelText(m.labels, s.labels, "le", "+Inf"), num(s.count))
		fmt.Fprintf(b, "%s_sum%s %s\n%s_count%s %s\n", m.name, labelText(m.labels, s.labels), num(s.sum),
			m.name, labelText(m.labels, s.labels), num(s.count))
	}
}

// Render returns every metric in the Prometheus text format, the process metrics last.
func (r *Registry) Render() string {
	var b strings.Builder
	r.mu.Lock()
	metrics := slices.Clone(r.metrics)
	r.mu.Unlock()
	for _, m := range metrics {
		if m.collect != nil {
			m.collect()
		}
		m.render(&b)
	}
	var dropped []string
	for _, m := range metrics {
		if d := m.Dropped(); d > 0 {
			dropped = append(dropped, fmt.Sprintf("libredi_metric_series_dropped_total{metric=%q} %d", m.name, d))
		}
	}
	if len(dropped) > 0 {
		b.WriteString("# HELP libredi_metric_series_dropped_total Label sets not recorded over the limit of a metric\n# TYPE libredi_metric_series_dropped_total counter\n")
		b.WriteString(strings.Join(dropped, "\n") + "\n")
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	fmt.Fprintf(&b, "# HELP process_uptime_seconds Time since the process started\n# TYPE process_uptime_seconds gauge\nprocess_uptime_seconds %s\n",
		num(time.Since(r.started).Seconds()))
	if rss, ok := residentBytes(); ok {
		fmt.Fprintf(&b, "# HELP process_resident_memory_bytes Resident memory\n# TYPE process_resident_memory_bytes gauge\nprocess_resident_memory_bytes %d\n", rss)
	}
	fmt.Fprintf(&b, "# HELP go_goroutines Goroutines\n# TYPE go_goroutines gauge\ngo_goroutines %d\n", runtime.NumGoroutine())
	fmt.Fprintf(&b, "# HELP go_heap_inuse_bytes Heap in use\n# TYPE go_heap_inuse_bytes gauge\ngo_heap_inuse_bytes %d\n", ms.HeapInuse)
	return b.String()
}

// residentBytes reads the resident set size on Linux.
func residentBytes() (uint64, bool) {
	b, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0, false
	}
	f := strings.Fields(string(b))
	if len(f) < 2 {
		return 0, false
	}
	pages, err := strconv.ParseUint(f[1], 10, 64)
	if err != nil {
		return 0, false
	}
	return pages * uint64(os.Getpagesize()), true
}

// Handler serves GET /metrics.
func (r *Registry) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/metrics" || (req.Method != http.MethodGet && req.Method != http.MethodHead) {
			http.NotFound(w, req)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		if req.Method == http.MethodGet {
			_, _ = w.Write([]byte(r.Render()))
		}
	})
}

// MetricsPort reads METRICS_PORT; zero means no metrics server.
func MetricsPort(getenv func(string) string) (int, error) {
	raw := getenv("METRICS_PORT")
	if raw == "" {
		return 0, nil
	}
	p, err := strconv.ParseUint(raw, 10, 16)
	if err != nil || p == 0 {
		return 0, fmt.Errorf("METRICS_PORT must be an integer between 1 and 65535, got %q", raw)
	}
	return int(p), nil
}
