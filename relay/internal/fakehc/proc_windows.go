//go:build windows

package fakehc

import (
	"syscall"

	"golang.org/x/sys/windows"
)

const stillActive = 259

// Alive reports whether pid still runs.
func Alive(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h) //nolint:errcheck
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == stillActive
}

// Kill ends pid at once.
func Kill(pid int) {
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return
	}
	windows.TerminateProcess(h, 1) //nolint:errcheck
	windows.CloseHandle(h)         //nolint:errcheck
}

// breakawayAttr starts a child outside its parent's job, as hc starts its
// core (herdr-core platform/windows.rs).
func breakawayAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{CreationFlags: windows.CREATE_BREAKAWAY_FROM_JOB | windows.CREATE_NO_WINDOW}
}
