package steady

import (
	"testing"
	"time"
)

func TestAFileThatNeverStaysAsItIsIsToldOfOnce(t *testing.T) {
	for name, c := range map[string]struct {
		interval time.Duration
		told     time.Duration // after the first change
	}{
		"looked at every five minutes":   {5 * time.Minute, time.Hour},
		"looked at every second":         {time.Second, time.Hour},
		"looked at every twenty minutes": {20 * time.Minute, 9 * 20 * time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			start := time.Unix(1_800_000_000, 0)
			var f Files
			times := 0
			for at := start; at.Sub(start) <= 5*time.Hour; at = at.Add(c.interval) {
				f.Look()
				if f.Changed("log.csv", at) {
					if times++; at.Sub(start) != c.told {
						t.Errorf("told after %v, want %v", at.Sub(start), c.told)
					}
				}
				if want := min(times, 1); f.Told() != want {
					t.Fatalf("%d files told of after %v, want %d", f.Told(), at.Sub(start), want)
				}
			}
			if times != 1 {
				t.Errorf("told %d times, want once", times)
			}
			// It stays as it is, or goes: forgotten, and counted again from nothing if it changes later.
			f.Look()
			if f.Told() != 0 {
				t.Error("still counted once it is steady")
			}
			f.Look()
			if f.Changed("log.csv", start.Add(24*time.Hour)) || f.Told() != 0 {
				t.Error("told of at its first change")
			}
		})
	}
}
