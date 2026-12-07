package main

import "golang.org/x/sys/windows"

// firstInstance claims the tray for this run. The claim is Windows's, so two
// launches at the same moment cannot both have it; it ends with the process.
func firstInstance() bool {
	name, _ := windows.UTF16PtrFromString(`Local\DariTray`)
	_, err := windows.CreateMutex(nil, false, name)
	return err != windows.ERROR_ALREADY_EXISTS
}

// yieldForeground lets the running copy bring the Dari window forward for
// this launch. Windows only lets the process the user just started do that,
// which is this one; without it the window stays behind and its taskbar
// button flashes.
func yieldForeground() {
	const anyProcess = ^uintptr(0) // ASFW_ANY
	windows.NewLazySystemDLL("user32.dll").NewProc("AllowSetForegroundWindow").Call(anyProcess)
}
