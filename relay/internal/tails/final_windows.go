//go:build windows

package tails

import (
	"os"

	"golang.org/x/sys/windows"
)

// finalPath names an open handle's file with GetFinalPathNameByHandle, which
// resolves symlinks, junctions, short names and the case on disk.
func finalPath(f *os.File) (string, bool, error) {
	var p string
	var rerr error
	sc, err := f.SyscallConn()
	if err != nil {
		return "", true, err
	}
	err = sc.Control(func(fd uintptr) {
		buf := make([]uint16, 512)
		for {
			n, err := windows.GetFinalPathNameByHandle(windows.Handle(fd), &buf[0], uint32(len(buf)), 0)
			if err != nil {
				rerr = err
				return
			}
			if int(n) < len(buf) {
				p = windows.UTF16ToString(buf[:n])
				return
			}
			buf = make([]uint16, n+1)
		}
	})
	if err != nil {
		return "", true, err
	}
	return normalizeWindowsFinal(p), true, rerr
}
