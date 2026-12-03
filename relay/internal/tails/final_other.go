//go:build !linux && !windows && !darwin

package tails

import (
	"errors"
	"os"
)

// finalPathOS has no way to name an open handle's file here, so the check
// fails closed: os.Root alone does not hold the rule that the opened file
// itself is a transcript under the root (a ".jsonl" symlink to another file in
// the same root passes it).
func finalPathOS(*os.File) (string, error) {
	return "", errors.New("tails: no handle path on this platform")
}
