//go:build windows

package hcfind

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func file(t *testing.T, path string) {
	os.MkdirAll(filepath.Dir(path), 0o755)
	if err := os.WriteFile(path, []byte("MZ"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func noPath(string) (string, error) { return "", errors.New("no") }

func TestWindowsOrder(t *testing.T) {
	home := t.TempDir()
	local := t.TempDir()
	t.Setenv("LOCALAPPDATA", local)
	cfg := filepath.Join(t.TempDir(), "my-hc.exe")
	onPath := filepath.Join(t.TempDir(), "hc.exe")
	installer := filepath.Join(local, "Programs", "herdr-core")
	for _, p := range []string{cfg, onPath, filepath.Join(installer, "hc.exe"), filepath.Join(installer, "herdr-core.exe"), filepath.Join(home, ".local", "bin", "hc.exe")} {
		file(t, p)
	}
	lp := func(string) (string, error) { return onPath, nil }
	if p, _ := Find(cfg, lp, home); p != cfg {
		t.Fatal("hc_path first", p)
	}
	if p, _ := Find("", lp, home); p != onPath {
		t.Fatal("then PATH", p)
	}
	if p, _ := Find("", noPath, home); p != filepath.Join(installer, "hc.exe") {
		t.Fatal("then the installer's folder", p)
	}
	os.Remove(filepath.Join(installer, "hc.exe"))
	if p, _ := Find("", noPath, home); p != filepath.Join(installer, "herdr-core.exe") {
		t.Fatal("then herdr-core.exe", p)
	}
	os.Remove(filepath.Join(installer, "herdr-core.exe"))
	if p, _ := Find("", noPath, home); p != filepath.Join(home, ".local", "bin", "hc.exe") {
		t.Fatal("then ~/.local/bin", p)
	}
	os.Remove(filepath.Join(home, ".local", "bin", "hc.exe"))
	// Not a program Windows runs directly.
	file(t, filepath.Join(home, ".local", "bin", "hc.cmd"))
	if _, err := Find("", noPath, home); err != ErrNotFound {
		t.Fatal(err)
	}
}
