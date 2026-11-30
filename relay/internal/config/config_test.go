package config

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestDefaults(t *testing.T) {
	c, err := Load(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 18765 || c.HTTPSPort != 18765 || c.MaxSessions != 8 || c.MaxSessionsPerDevice != 4 || c.HCPath != "" {
		t.Fatalf("%+v", c)
	}
}

func TestFile(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, FileName), []byte("port = 18767\nhc_path = \"/opt/hc\"\nmax_sessions = 2\n"), 0o600)
	c, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 18767 || c.HTTPSPort != 18767 || c.HCPath != "/opt/hc" || c.MaxSessions != 2 || c.MaxSessionsPerDevice != 4 {
		t.Fatalf("%+v", c)
	}
}

func TestBadFile(t *testing.T) {
	for _, body := range []string{"port = 70000\n", "port = \"x\"\n", "max_sessions = -1\n", "[[["} {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, FileName), []byte(body), 0o600)
		if _, err := Load(dir); err == nil {
			t.Fatalf("%q accepted", body)
		}
	}
}

func TestDirAndSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix paths; Windows is TestWindowsPipe")
	}
	t.Setenv(EnvSocket, "")
	t.Setenv(EnvHome, "/tmp/relay-x")
	if d, _ := Dir(); d != "/tmp/relay-x" {
		t.Fatal(d)
	}
	if s := ControlSocket("/tmp/relay-x"); s != "/tmp/relay-x/control.sock" {
		t.Fatal(s)
	}
	t.Setenv(EnvSocket, "/tmp/s.sock")
	if s := ControlSocket("/tmp/relay-x"); s != "/tmp/s.sock" {
		t.Fatal(s)
	}
	t.Setenv(EnvSocket, "")
	t.Setenv(EnvHome, "")
	t.Setenv("XDG_RUNTIME_DIR", "/run/user/4242")
	want := "/run/user/4242/gjetr-relay.sock"
	if runtime.GOOS == "darwin" {
		want = "/cfg/control.sock"
	}
	if s := ControlSocket("/cfg"); s != want {
		t.Fatal(s)
	}
}
