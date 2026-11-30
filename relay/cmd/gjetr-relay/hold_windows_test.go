//go:build windows

package main

import (
	"testing"

	"golang.org/x/sys/windows"
)

// holdAsRunning opens path the way the loader holds a running program's
// image: sharing read and delete, not write.
func holdAsRunning(t *testing.T, path string) func() {
	t.Helper()
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() { windows.CloseHandle(h) } //nolint:errcheck
}
