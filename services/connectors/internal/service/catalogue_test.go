package service

import (
	"cmp"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/server"
)

// The connectors export the metrics that contracts/metrics/metrics.json says, no more and no less,
// with the same type, labels and help: the alerts and the dashboards are checked against that file.
func TestTheMetricsAreThoseOfTheCatalogue(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contracts", "metrics", "metrics.json"))
	if err != nil {
		t.Fatal(err)
	}
	var catalogue struct {
		Metrics []struct {
			obs.Description
			From []string `json:"from"`
		} `json:"metrics"`
	}
	if err := json.Unmarshal(raw, &catalogue); err != nil {
		t.Fatal(err)
	}
	want := map[string]obs.Description{}
	for _, m := range catalogue.Metrics {
		if slices.Contains(m.From, "connectors") {
			want[m.Name] = m.Description
		}
	}
	registry := obs.NewRegistry()
	newServiceMetrics(registry, 0)
	as2.NewMetrics(registry)
	apiCircuit(slog.New(slog.DiscardHandler), registry)
	server.NewLimiter(registry)
	if _, err := jobs.NewConsumer(jobs.Options{Queue: &jobs.Memory{}, Queues: []string{DefaultQueue},
		Handler: (&Service{}).handle, Metrics: registry}); err != nil {
		t.Fatal(err)
	}
	got := registry.Describe()
	slices.SortFunc(got, func(a, b obs.Description) int { return cmp.Compare(a.Name, b.Name) })
	for _, m := range got {
		if m.Labels == nil {
			m.Labels = []string{}
		}
		if w, ok := want[m.Name]; !ok {
			entry, _ := json.Marshal(m)
			t.Errorf("%s is not in contracts/metrics/metrics.json. Add, in the order of the names, and with the values of its labels:\n"+
				"%s, \"from\": [\"connectors\"]}\nthen: pnpm --filter @libredi/contracts generate:metrics", m.Name, entry[:len(entry)-1])
		} else if !reflect.DeepEqual(m, w) {
			t.Errorf("registered %+v, the catalogue says %+v", m, w)
		}
		delete(want, m.Name)
	}
	for name := range want {
		t.Errorf("the catalogue says %s, which is not registered", name)
	}
	// What Prometheus reads says the same, once for each metric. The metric of what was dropped is
	// there once something was.
	types := map[string]string{}
	for line := range strings.Lines(registry.Render()) {
		if name, kind, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(line), "# TYPE "), " "); ok && strings.HasPrefix(line, "# TYPE ") {
			if types[name] != "" {
				t.Errorf("%s has its type twice", name)
			}
			types[name] = kind
		}
	}
	for _, m := range got {
		if m.Name != "libredi_metric_series_dropped_total" && types[m.Name] != m.Type {
			t.Errorf("%s is written as %q, registered as a %s", m.Name, types[m.Name], m.Type)
		}
	}
}
