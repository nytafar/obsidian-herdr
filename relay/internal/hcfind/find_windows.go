//go:build windows

package hcfind

import (
	"os"
	"path/filepath"
	"strings"
)

const notFoundText = `hc not found (looked at hc_path, PATH, %LOCALAPPDATA%\Programs\herdr-core\hc.exe, ~\.local\bin\hc.exe, and herdr-core.exe beside each)`

// folderCandidates are the paths tried after PATH: herdr-core's Windows
// installer puts hc.exe and herdr-core.exe in %LOCALAPPDATA%\Programs\herdr-core
// (measured on Windows 11, hc 0.1.22), then ~\.local\bin as on Unix.
func folderCandidates(home string) []string {
	var dirs []string
	local := os.Getenv("LOCALAPPDATA")
	if local == "" && home != "" {
		local = filepath.Join(home, "AppData", "Local")
	}
	if local != "" {
		dirs = append(dirs, filepath.Join(local, "Programs", "herdr-core"))
	}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"))
	}
	var out []string
	for _, d := range dirs {
		out = append(out, filepath.Join(d, "hc.exe"), filepath.Join(d, "herdr-core.exe"))
	}
	return out
}

// executable: a regular file Windows runs directly. Mode bits mean nothing
// here, so the extension decides; hc ships as .exe.
func executable(p string) bool {
	st, err := os.Stat(p)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	switch strings.ToLower(filepath.Ext(p)) {
	case ".exe", ".com":
		return true
	}
	return false
}
