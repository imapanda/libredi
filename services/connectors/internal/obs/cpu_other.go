//go:build !unix

package obs

func cpuSeconds() (float64, bool) { return 0, false }
