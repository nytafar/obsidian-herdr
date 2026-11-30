// Package hcfind finds the herdr-core binary: the config's hc_path, then
// PATH, then ~/.local/bin/hc, then ~/.local/bin/herdr-core. Non-interactive
// environments (SSH, systemd) often lack ~/.local/bin on PATH. On Windows the
// folders after PATH are herdr-core's installer's,
// %LOCALAPPDATA%\Programs\herdr-core, then ~\.local\bin, each with hc.exe and
// herdr-core.exe.
package hcfind

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

// ErrNotFound: no candidate is an executable file.
var ErrNotFound = errors.New(notFoundText)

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
	for _, p := range folderCandidates(home) {
		if executable(p) {
			return p, nil
		}
	}
	return "", ErrNotFound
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
