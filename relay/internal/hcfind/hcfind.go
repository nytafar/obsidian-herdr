// Package hcfind finds the herdr-core binary: the config's hc_path, then
// PATH, then ~/.local/bin/hc, then ~/.local/bin/herdr-core. Non-interactive
// environments (SSH, systemd) often lack ~/.local/bin on PATH.
package hcfind

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

// ErrNotFound: no candidate is an executable file.
var ErrNotFound = errors.New("hc not found (looked at hc_path, PATH, ~/.local/bin/hc, ~/.local/bin/herdr-core)")

// Find returns the first candidate that is an executable file.
func Find(configured string, lookPath func(string) (string, error), home string) (string, error) {
	if configured != "" && executable(configured) {
		return configured, nil
	}
	if p, err := lookPath("hc"); err == nil {
		if abs, err := filepath.Abs(p); err == nil {
			return abs, nil
		}
		return p, nil
	}
	if home != "" {
		for _, name := range []string{"hc", "herdr-core"} {
			p := filepath.Join(home, ".local", "bin", name)
			if executable(p) {
				return p, nil
			}
		}
	}
	return "", ErrNotFound
}

func executable(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}

// Version runs `<hc> --version` and returns the version: "hc 0.1.19" gives
// "0.1.19". Anything else is returned trimmed as it came.
func Version(r runner.Runner, path string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res := r.Run(ctx, path, "--version")
	if res.Err != nil {
		return "", errors.New("hc --version failed: " + firstLine(res.Output()))
	}
	out := firstLine(strings.TrimSpace(string(res.Stdout)))
	if f := strings.Fields(out); len(f) == 2 {
		return f[1], nil
	}
	return out, nil
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
