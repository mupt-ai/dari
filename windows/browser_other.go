//go:build !windows

package main

import (
	"os/exec"
	"runtime"
)

// openBrowser opens a page in the user's default browser, for running the app
// off Windows while developing it.
func openBrowser(page string) error {
	if runtime.GOOS == "darwin" {
		return exec.Command("open", page).Start()
	}
	return exec.Command("xdg-open", page).Start()
}
