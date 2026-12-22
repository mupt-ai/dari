//go:build !windows

package gateway

import (
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

const exeSuffix = ""

// stopSignals ask a gateway to stop, then force it.
var stopSignals = []os.Signal{syscall.SIGTERM, syscall.SIGKILL}

// gatewayRunning reports whether pid is a live process running binary. A
// zombie counts as exited: it holds no port and serves nothing.
func gatewayRunning(pid int, binary string) bool {
	out, err := exec.Command("ps", "-o", "stat=,command=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return false
	}
	stat, command, _ := strings.Cut(strings.TrimSpace(string(out)), " ")
	return !strings.HasPrefix(stat, "Z") && runs(command, binary)
}

// alive reports whether pid is a process that has not exited, whatever it
// runs: a gateway just started may not be the gateway binary yet.
func alive(pid int) bool {
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	stat := strings.TrimSpace(string(out))
	return err == nil && stat != "" && !strings.HasPrefix(stat, "Z")
}

// gatewayPid is a process running binary, other than those in except, 0 when
// there is none.
func gatewayPid(binary string, except []int) int {
	out, err := exec.Command("ps", "-axo", "pid=,stat=,command=").Output()
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(out), "\n") {
		id, rest, _ := strings.Cut(strings.TrimSpace(line), " ")
		stat, command, _ := strings.Cut(strings.TrimSpace(rest), " ")
		if strings.HasPrefix(stat, "Z") || !runs(command, binary) {
			continue
		}
		if pid, err := strconv.Atoi(id); err == nil && !slices.Contains(except, pid) {
			return pid
		}
	}
	return 0
}
