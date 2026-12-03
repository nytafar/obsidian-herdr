//go:build unix

package tails

import (
	"errors"
	"os"
	"syscall"
)

// linkCount is how many names the open file has, from its stat.
func linkCount(_ *os.File, fi os.FileInfo) (uint64, error) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, errors.New("tails: no link count")
	}
	return uint64(st.Nlink), nil
}
