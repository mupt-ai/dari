package gateway

import (
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const exeSuffix = ".exe"

// stopSignals stop a gateway: Windows has no signal to ask, only to end it.
var stopSignals = []os.Signal{os.Kill}

// imagePath is the program a live process runs, and whether pid is one.
func imagePath(pid int) (string, bool) {
	if pid <= 0 {
		return "", false
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return "", false
	}
	defer windows.CloseHandle(handle)
	var code uint32
	if windows.GetExitCodeProcess(handle, &code) != nil || code != 259 { // STILL_ACTIVE
		return "", false
	}
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buffer))
	if err := windows.QueryFullProcessImageName(handle, 0, &buffer[0], &size); err != nil {
		return "", true
	}
	return windows.UTF16ToString(buffer[:size]), true
}

// gatewayRunning reports whether pid is a live process running binary.
func gatewayRunning(pid int, binary string) bool {
	path, ok := imagePath(pid)
	return ok && strings.EqualFold(filepath.Clean(path), filepath.Clean(binary))
}

// alive reports whether pid is a process that has not exited, whatever it runs.
func alive(pid int) bool {
	_, ok := imagePath(pid)
	return ok
}

// gatewayPid is the process running binary, 0 when there is none.
func gatewayPid(binary string) int {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	name := filepath.Base(binary)
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), name) && gatewayRunning(int(entry.ProcessID), binary) {
			return int(entry.ProcessID)
		}
	}
	return 0
}
