//go:build !unix

package cli

import "os"

// notifyResize does nothing where there is no resize signal: the page is laid
// out again on the next key.
func notifyResize(chan<- os.Signal) {}
