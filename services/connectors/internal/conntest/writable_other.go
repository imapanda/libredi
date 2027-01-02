//go:build !unix

package conntest

// writable is not known without writing: the service runs on Linux.
func writable(string) bool { return true }
