//go:build windows

package tails

import (
	"os"

	"golang.org/x/sys/windows"
)

// linkCount is how many names the open file has, from
// GetFileInformationByHandle on the handle itself.
func linkCount(f *os.File, _ os.FileInfo) (uint64, error) {
	var info windows.ByHandleFileInformation
	var rerr error
	sc, err := f.SyscallConn()
	if err != nil {
		return 0, err
	}
	err = sc.Control(func(fd uintptr) {
		rerr = windows.GetFileInformationByHandle(windows.Handle(fd), &info)
	})
	if err != nil {
		return 0, err
	}
	if rerr != nil {
		return 0, rerr
	}
	return uint64(info.NumberOfLinks), nil
}
