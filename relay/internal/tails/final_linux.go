//go:build linux

package tails

import (
	"os"
	"strconv"
)

// finalPathOS names an open handle's file through /proc/self/fd. Without
// /proc the check fails closed.
func finalPathOS(f *os.File) (string, error) {
	var p string
	var rerr error
	sc, err := f.SyscallConn()
	if err != nil {
		return "", err
	}
	err = sc.Control(func(fd uintptr) {
		p, rerr = os.Readlink("/proc/self/fd/" + strconv.FormatUint(uint64(fd), 10))
	})
	if err != nil {
		return "", err
	}
	return p, rerr
}
