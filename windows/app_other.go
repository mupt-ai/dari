//go:build !windows

package main

import "fmt"

// platformMain runs the app without a tray, for developing the Dari window off
// Windows: it prints the address to open, and serves until stopped.
func platformMain(srv *server, _ []string) {
	if err := remember(srv); err != nil {
		fail(err)
	}
	fmt.Println("Dari window:", srv.windowURL())
	select {}
}

func message(title, text string) { fmt.Println(title+":", text) }
