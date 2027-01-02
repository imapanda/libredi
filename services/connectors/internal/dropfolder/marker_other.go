//go:build !linux

package dropfolder

import (
	"io/fs"
	"time"
)

// changedAt is not known here: the connectors run on Linux, and are only built elsewhere to work
// on them.
func changedAt(fs.FileInfo) time.Time { return time.Time{} }
