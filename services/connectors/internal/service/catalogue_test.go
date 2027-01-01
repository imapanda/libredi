package service

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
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
			t.Errorf("%s is not in the catalogue", m.Name)
		} else if !reflect.DeepEqual(m, w) {
			t.Errorf("registered %+v, the catalogue says %+v", m, w)
		}
		delete(want, m.Name)
	}
	for name := range want {
		t.Errorf("the catalogue says %s, which is not registered", name)
	}
}
