//go:build !windows

package cli

import (
	"os"
	"syscall"
)

// lockFile opens path and takes an flock on it, shared or exclusive, waiting
// for it. Closing the file, or the process exiting, releases it.
func lockFile(path string, exclusive bool) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	how := syscall.LOCK_SH
	if exclusive {
		how = syscall.LOCK_EX
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
