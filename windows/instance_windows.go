package main

import "golang.org/x/sys/windows"

// firstInstance claims the tray for this run. The claim is Windows's, so two
// launches at the same moment cannot both have it; it ends with the process.
func firstInstance() bool {
	name, _ := windows.UTF16PtrFromString(`Local\DariTray`)
	_, err := windows.CreateMutex(nil, false, name)
	return err != windows.ERROR_ALREADY_EXISTS
}
