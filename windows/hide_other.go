//go:build !windows

package main

import "os/exec"

func hide(*exec.Cmd) {}

func openSetup(path, agent string) error { return exec.Command(path, "setup", agent).Run() }
