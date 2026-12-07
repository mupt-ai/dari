package gateway

import (
	"os/exec"
	"syscall"
)

// detach starts cmd in its own process group with no console, so it outlives
// the command that started it and no window opens for it.
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP | 0x08000000, // CREATE_NO_WINDOW
	}
}
