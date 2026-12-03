//go:build !unix && !windows

package tails

import (
	"errors"
	"os"
)

// linkCount is not known here, so every file is refused.
func linkCount(*os.File, os.FileInfo) (uint64, error) {
	return 0, errors.New("tails: no link count on this platform")
}
