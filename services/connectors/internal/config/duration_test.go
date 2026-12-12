package config

import (
	"encoding/json"
	"testing"
	"time"
)

func TestDurationReadsGoDurationsAndNanoseconds(t *testing.T) {
	for in, want := range map[string]time.Duration{
		`"30s"`:       30 * time.Second,
		`"1m30s"`:     90 * time.Second,
		`"500ms"`:     500 * time.Millisecond,
		`30000000000`: 30 * time.Second, // as the transports' timeouts were written before
		`0`:           0,
	} {
		var d Duration
		if err := json.Unmarshal([]byte(in), &d); err != nil || time.Duration(d) != want {
			t.Errorf("%s: got %v, %v; want %v", in, time.Duration(d), err, want)
		}
	}
	for _, in := range []string{`"30"`, `"soon"`, `true`, `1.5`, `{}`} {
		var d Duration
		if err := json.Unmarshal([]byte(in), &d); err == nil {
			t.Errorf("%s: read as %v, want an error", in, time.Duration(d))
		}
	}
	if b, err := json.Marshal(Duration(90 * time.Second)); err != nil || string(b) != `"1m30s"` {
		t.Fatalf("written as %s, %v", b, err)
	}
}
