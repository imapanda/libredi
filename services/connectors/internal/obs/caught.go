package obs

import (
	"path"
	"strings"
)

// Caught runs f, one piece of the work (a poll, a file, a delivery, a request), and gives its panic
// back as the error of that work: in Go, a panic nobody recovers ends the process, and a partner's
// server whose answer leads to one would do so again at each poll (docs/failure-modes.md).
//
// What f holds must be given back by its defers. What the services share is not protected by it, and
// a panic there still ends the process.
func Caught(f func() error) (err error) {
	defer Recovered(&err)
	return f()
}

// At is the function and the line that panicked, for the logs: a place of the code, which quotes
// nothing. The first one below the frames of the panic itself, or "unknown".
func (e *PanicError) At() string {
	_, below, found := strings.Cut(string(e.Stack), "\npanic(")
	lines := strings.Split(below, "\n") // a call, then its file, and so on
	for i := 2; found && i+1 < len(lines); i += 2 {
		if strings.HasPrefix(lines[i], "runtime.") {
			continue
		}
		call := path.Base(lines[i])
		if end := strings.LastIndexByte(call, '('); end > 0 {
			call = call[:end]
		}
		file, _, _ := strings.Cut(path.Base(strings.TrimSpace(lines[i+1])), " ")
		return call + " (" + file + ")"
	}
	return "unknown"
}
