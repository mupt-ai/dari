package cli

import (
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/unix"
)

// thisMac names the chip and reports its memory; ok is false where the local
// engine cannot run (Intel Macs).
func thisMac() (chip string, memory uint64, ok bool) {
	chip, _ = unix.Sysctl("machdep.cpu.brand_string")
	memory, _ = unix.SysctlUint64("hw.memsize")
	return chip, memory, runtime.GOARCH == "arm64" && memory > 0
}

// inputReady waits up to d for the terminal to have a key to read.
func inputReady(f *os.File, d time.Duration) bool {
	fds := []unix.PollFd{{Fd: int32(f.Fd()), Events: unix.POLLIN}}
	n, _ := unix.Poll(fds, int(d.Milliseconds()))
	return n > 0
}
