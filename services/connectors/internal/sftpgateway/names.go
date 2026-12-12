package sftpgateway

import (
	"path"
	"strings"
)

// temporarySuffixes are the endings clients give a file while they write it, before they
// rename it to its real name: WinSCP's ".filepart", the ".part" of FileZilla and others, and
// ".tmp".
var temporarySuffixes = []string{".tmp", ".part", ".filepart"}

// Temporary reports whether a file name is one a client gives a file while it writes it: a
// hidden name (".orders.edi", as rsync and SFTPGo's own atomic uploads write) or a temporary
// suffix, in any case. Such a file is not complete yet: it is renamed once it is.
func Temporary(name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	lower := strings.ToLower(name)
	for _, suffix := range temporarySuffixes {
		if strings.HasSuffix(lower, suffix) {
			return true
		}
	}
	return false
}

// Recordable reports whether the file at a virtual path is one to record: directly in the in
// folder, under a name that is not Temporary. SFTPGo's rules post every upload into the in
// folder, and every rename whose source is there or in the home folder, wherever it goes
// (infra/sftpgo/upload-rule.json): the hook records only these.
func Recordable(virtualPath string) bool {
	return path.Dir(virtualPath) == InDir && !Temporary(path.Base(virtualPath))
}
