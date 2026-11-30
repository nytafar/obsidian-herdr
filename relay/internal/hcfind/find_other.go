//go:build !windows

package hcfind

import (
	"os"
	"path/filepath"
)

const notFoundText = "hc not found (looked at hc_path, PATH, ~/.local/bin/hc, ~/.local/bin/herdr-core)"

// folderCandidates are the paths tried after PATH.
func folderCandidates(home string) []string {
	if home == "" {
		return nil
	}
	return []string{filepath.Join(home, ".local", "bin", "hc"), filepath.Join(home, ".local", "bin", "herdr-core")}
}

func executable(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}
