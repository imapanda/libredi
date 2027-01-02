// Package steady tells of the files of a source that change at every look at them. A source takes a
// file once two looks in a row agree on it, so such a file is never taken, and nobody would know: a
// program that appends to one file all day, or a server that gives the time of the listing instead of
// the file's own (#879).
package steady

import "time"

// A file is told of once it has changed at Looks looks in a row, over After at least.
const (
	Looks = 10
	After = time.Hour
)

// Files remembers the files that change, from one look to the next. The zero value is ready to use.
type Files struct {
	before, now map[string]file
}

type file struct {
	since time.Time
	looks int
	told  bool
}

// Look starts a look at the source: the files that are not said to have Changed in it are forgotten.
func (f *Files) Look() { f.before, f.now = f.now, map[string]file{} }

// Changed says that a file is not as the look before found it. It reports whether it is time to tell a
// person, once for a file that goes on changing.
func (f *Files) Changed(name string, at time.Time) bool {
	e, known := f.before[name]
	if !known {
		e.since = at
	}
	e.looks++
	tell := !e.told && e.looks >= Looks && at.Sub(e.since) >= After
	e.told = e.told || tell
	f.now[name] = e
	return tell
}

// Told is how many files a person was told of, and go on changing.
func (f *Files) Told() int {
	n := 0
	for _, e := range f.now {
		if e.told {
			n++
		}
	}
	return n
}
