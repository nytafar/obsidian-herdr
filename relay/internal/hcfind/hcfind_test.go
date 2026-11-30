//go:build !windows

package hcfind

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func exe(t *testing.T, path string) {
	os.MkdirAll(filepath.Dir(path), 0o755)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func noPath(string) (string, error) { return "", errors.New("no") }

func TestOrder(t *testing.T) {
	home := t.TempDir()
	cfg := filepath.Join(t.TempDir(), "my-hc")
	onPath := filepath.Join(t.TempDir(), "hc")
	exe(t, cfg)
	exe(t, onPath)
	exe(t, filepath.Join(home, ".local/bin/hc"))
	exe(t, filepath.Join(home, ".local/bin/herdr-core"))
	lp := func(string) (string, error) { return onPath, nil }

	if p, _ := Find(cfg, lp, home); p != cfg {
		t.Fatal("hc_path first", p)
	}
	if p, _ := Find("", lp, home); p != onPath {
		t.Fatal("then PATH", p)
	}
	if p, _ := Find(filepath.Join(home, "missing"), noPath, home); p != filepath.Join(home, ".local/bin/hc") {
		t.Fatal("then ~/.local/bin/hc", p)
	}
	os.Remove(filepath.Join(home, ".local/bin/hc"))
	if p, _ := Find("", noPath, home); p != filepath.Join(home, ".local/bin/herdr-core") {
		t.Fatal("then herdr-core", p)
	}
	os.Remove(filepath.Join(home, ".local/bin/herdr-core"))
	if _, err := Find("", noPath, home); err != ErrNotFound {
		t.Fatal(err)
	}
}

func TestNotExecutableIsSkipped(t *testing.T) {
	home := t.TempDir()
	p := filepath.Join(home, ".local/bin/hc")
	exe(t, p)
	os.Chmod(p, 0o644)
	if _, err := Find("", noPath, home); err != ErrNotFound {
		t.Fatal(err)
	}
}
