package dropfolder

import (
	"io/fs"
	"syscall"
	"time"
)

// changedAt is when the file system last saw the file change. Nothing that copies a file with its
// times can set it, so it tells a marker written again from the one that was there.
func changedAt(info fs.FileInfo) time.Time {
	if s, ok := info.Sys().(*syscall.Stat_t); ok {
		return time.Unix(s.Ctim.Unix())
	}
	return time.Time{}
}
