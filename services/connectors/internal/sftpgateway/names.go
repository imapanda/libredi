package sftpgateway

import (
	"path"
	"strings"
)

// temporarySuffixes are the endings clients give a file while they write it, before they
// rename it to its real name: WinSCP's ".filepart", the ".part" of FileZilla and others, and
// ".tmp".
var temporarySuffixes = []string{".tmp", ".part", ".filepart"}

// uploading begins the name SFTPGo gives a file while its upload runs (v2.8.0, atomic uploads).
const uploading = ".sftpgo-upload."

// Temporary reports whether a file name is one a client gives a file while it writes it: a
// hidden name (".orders.edi", as rsync and SFTPGo's own atomic uploads write) or a temporary
// suffix, in any case of the ASCII letters. Such a file is not complete yet: it is renamed once
// it is.
func Temporary(name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	for _, suffix := range temporarySuffixes {
		if len(name) >= len(suffix) && equalFoldASCII(name[len(name)-len(suffix):], suffix) {
			return true
		}
	}
	return false
}

// equalFoldASCII compares a and b with the case of the ASCII letters only: strings.ToLower
// would also turn other letters into ASCII ones ("İ" into "i"), so that "a.fİlepart" would pass
// for a temporary name and never be recorded.
func equalFoldASCII(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range len(a) {
		x, y := a[i], b[i]
		if 'A' <= x && x <= 'Z' {
			x += 'a' - 'A'
		}
		if 'A' <= y && y <= 'Z' {
			y += 'a' - 'A'
		}
		if x != y {
			return false
		}
	}
	return true
}

// Recordable reports whether the file at a virtual path is one to record: directly in the in
// folder, under a name that is not Temporary, and written as SFTPGo writes a path, clean (no
// "//", "." or "..", no "/" at the end), so that the path that names the message, and its
// idempotency key, are the ones the sweeper gives the same file. SFTPGo's rules post every
// upload into the in folder, and every rename whose source is there or in the home folder,
// wherever it goes (infra/sftpgo/upload-rule.json): the hook records only these.
func Recordable(virtualPath string) bool {
	return path.Clean(virtualPath) == virtualPath && path.Dir(virtualPath) == InDir &&
		!Temporary(path.Base(virtualPath))
}
