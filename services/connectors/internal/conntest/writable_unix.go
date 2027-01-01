//go:build unix

package conntest

import "syscall"

// writable reports whether this process may create files in dir, without creating one.
func writable(dir string) bool {
	const write, search = 0x2, 0x1
	return syscall.Access(dir, write|search) == nil
}
