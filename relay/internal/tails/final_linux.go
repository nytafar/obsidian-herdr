//go:build linux

package tails

import (
	"os"
	"strconv"
)

// finalPath names an open handle's file through /proc/self/fd. Without /proc
// the check fails closed.
func finalPath(f *os.File) (string, bool, error) {
	var p string
	var rerr error
	sc, err := f.SyscallConn()
	if err != nil {
		return "", true, err
	}
	err = sc.Control(func(fd uintptr) {
		p, rerr = os.Readlink("/proc/self/fd/" + strconv.FormatUint(uint64(fd), 10))
	})
	if err != nil {
		return "", true, err
	}
	return p, true, rerr
}
