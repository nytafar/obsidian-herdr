//go:build darwin

package tails

import (
	"bytes"
	"errors"
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

// getpathSize is MAXPATHLEN, what F_GETPATH writes at most. A variable, so
// the buffer is made on the heap and cannot move during the call.
var getpathSize = 1024

// finalPathOS names an open handle's file with fcntl(F_GETPATH), which gives
// the path the kernel holds for the vnode, symlinks resolved. Any failure
// fails the check.
func finalPathOS(f *os.File) (string, error) {
	var p string
	var rerr error
	sc, err := f.SyscallConn()
	if err != nil {
		return "", err
	}
	err = sc.Control(func(fd uintptr) {
		buf := make([]byte, getpathSize)
		_, rerr = unix.FcntlInt(fd, unix.F_GETPATH, int(uintptr(unsafe.Pointer(&buf[0]))))
		runtime.KeepAlive(buf)
		if rerr != nil {
			return
		}
		n := bytes.IndexByte(buf, 0)
		if n <= 0 {
			rerr = errors.New("tails: F_GETPATH gave no path")
			return
		}
		p = string(buf[:n])
	})
	if err != nil {
		return "", err
	}
	return p, rerr
}
