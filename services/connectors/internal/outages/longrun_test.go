package outages

import (
	"context"
	"io"
	"math/rand/v2"
	"net"
	"os"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync"
	"testing"
	"time"
)

// A transport that its server fails in a different way at each call, for a long time, holds no more
// goroutines, sockets or memory at the end than after a while. A few seconds by default, longer with
// LIBREDI_LONG_RUN=20 (docs/development.md).
func TestLongRunOfEveryTransportLeavesNothingBehind(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	rounds := 4
	if n, err := strconv.Atoi(os.Getenv("LIBREDI_LONG_RUN")); err == nil && n > 1 {
		rounds *= n
	}
	kinds := make([]trouble, 0, len(troubles))
	for what, do := range troubles {
		if what != drip { // ends some of the calls only when their caller says so: too slow for here
			kinds = append(kinds, do)
		}
	}
	type endpoint struct {
		use  call
		host string
		port int
	}
	// A connection left to the garbage collector is closed by it, sooner or later: it only runs when
	// the test says so, once the connections are counted.
	defer debug.SetGCPercent(debug.SetGCPercent(-1))
	var dice sync.Mutex
	random := rand.New(rand.NewPCG(seed, 1))
	before, files := runtime.NumGoroutine(), openFiles()
	endpoints := map[string]endpoint{}
	var closers []func()
	for name, use := range calls(t) {
		host, port, closeServer := server(t, func(c net.Conn, stop <-chan struct{}) {
			dice.Lock()
			do := kinds[random.IntN(len(kinds))]
			dice.Unlock()
			// The server's side ends with the client's: what is left open is the client's.
			left := make(chan struct{})
			go func() { _, _ = io.Copy(io.Discard, c); close(left) }()
			go func() {
				select {
				case <-stop:
					_ = c.Close()
				case <-left:
				}
			}()
			do(c, left)
		})
		closers = append(closers, closeServer)
		endpoints[name] = endpoint{use, host, port}
	}
	listening := openFiles()
	round := func() uint64 {
		var all sync.WaitGroup
		for name, e := range endpoints {
			all.Go(func() {
				for range 5 {
					ctx, cancel := context.WithTimeout(t.Context(), whole)
					if err := e.use(ctx, e.host, e.port); err == nil {
						t.Errorf("%s did not fail", name)
					}
					cancel()
				}
			})
		}
		all.Wait()
		// One idle connection for each at most, kept for its next call.
		waitFor(t, listening+len(endpoints))
		for range 3 {
			runtime.GC()
		}
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	round()
	heap := round()
	var end uint64
	for range rounds {
		end = round()
	}
	if more := int64(end) - int64(heap); more > 2<<20 {
		t.Errorf("%d KiB more on the heap after %d rounds", more>>10, rounds)
	}
	for _, closeServer := range closers {
		closeServer()
	}
	leftBehind(t, before)
	waitFor(t, files)
	t.Logf("heap %d KiB, then %d KiB", heap>>10, end>>10)
}

// waitFor fails when more files and sockets stay open than most, once they have had time to close.
func waitFor(t *testing.T, most int) {
	t.Helper()
	deadline := time.Now().Add(own)
	for openFiles() > most {
		if time.Now().After(deadline) {
			t.Fatalf("%d files or sockets left open", openFiles()-most)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// openFiles is how many files and sockets the process holds; 0 where the system does not say.
func openFiles() int {
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return 0
	}
	return len(entries)
}
