package main

import "os/exec"

// openBrowser opens a page in the user's default browser.
func openBrowser(page string) error {
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", page)
	hide(cmd)
	return cmd.Start()
}
