package cli

import "os"

// Windows runs no local engine, only borrows a forwarded one, so there is
// nothing for sessions to coordinate.
func lockFile(path string, _ bool) (*os.File, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
}
