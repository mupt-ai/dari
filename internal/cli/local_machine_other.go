//go:build !darwin

package cli

import (
	"os"
	"time"
)

func thisMac() (string, uint64, bool) { return "", 0, false }

// inputReady is only used by the local model download, which needs a Mac.
func inputReady(_ *os.File, d time.Duration) bool { time.Sleep(d); return false }
