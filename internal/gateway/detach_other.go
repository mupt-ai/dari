//go:build !unix && !windows

package gateway

import "os/exec"

func detach(*exec.Cmd) {}
