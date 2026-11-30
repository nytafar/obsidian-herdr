//go:build !windows

// install.sh is the Linux and macOS installer; Windows has install.ps1
// (install_ps1_test.go).

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// install.sh, offline: the platform mapping, picking the newest relay-v*
// release, the pin, and the checksum refusal. Downloads come from file://.

const script = "../../install.sh"

func runInstall(t *testing.T, env []string, args ...string) (string, error) {
	t.Helper()
	cmd := exec.Command("sh", append([]string{script}, args...)...)
	cmd.Env = append([]string{"PATH=" + os.Getenv("PATH")}, env...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func TestInstallAssetNames(t *testing.T) {
	cases := map[[2]string]string{
		{"Linux", "x86_64"}:  "gjetr-relay-linux-amd64",
		{"Linux", "aarch64"}: "gjetr-relay-linux-arm64",
		{"Darwin", "arm64"}:  "gjetr-relay-darwin-arm64",
		{"Darwin", "x86_64"}: "gjetr-relay-darwin-amd64",
	}
	for in, want := range cases {
		out, err := runInstall(t, []string{"HOME=/nonexistent", "GJETR_RELAY_UNAME_S=" + in[0], "GJETR_RELAY_UNAME_M=" + in[1]}, "--print-asset")
		if err != nil || strings.TrimSpace(out) != want {
			t.Fatalf("%v: %q %v", in, out, err)
		}
	}
	for _, in := range [][2]string{{"FreeBSD", "x86_64"}, {"Linux", "armv7l"}, {"MINGW64_NT", "x86_64"}} {
		if out, err := runInstall(t, []string{"HOME=/nonexistent", "GJETR_RELAY_UNAME_S=" + in[0], "GJETR_RELAY_UNAME_M=" + in[1]}, "--print-asset"); err == nil {
			t.Fatalf("%v accepted: %s", in, out)
		}
	}
}

type fakeRelease struct {
	dir, home string
	env       []string
}

func newFakeRelease(t *testing.T, tags []string, corrupt bool) *fakeRelease {
	t.Helper()
	if _, err := exec.LookPath("curl"); err != nil {
		t.Skip("curl not installed")
	}
	dir := t.TempDir()
	home := t.TempDir()
	var rel strings.Builder
	rel.WriteString("[")
	for i, tag := range append([]string{"0.8.0-beta.11"}, tags...) {
		if i > 0 {
			rel.WriteString(",")
		}
		rel.WriteString(`{"url":"x","tag_name":"` + tag + `","name":"` + tag + `","prerelease":true}`)
	}
	rel.WriteString("]")
	os.WriteFile(filepath.Join(dir, "releases.json"), []byte(rel.String()), 0o644)
	asset := "gjetr-relay-linux-amd64"
	for _, tag := range tags {
		os.MkdirAll(filepath.Join(dir, tag), 0o755)
		body := []byte("#!/bin/sh\necho " + tag + "\n")
		os.WriteFile(filepath.Join(dir, tag, asset), body, 0o644)
		sum := sha256.Sum256(body)
		if corrupt {
			sum[0] ^= 1
		}
		os.WriteFile(filepath.Join(dir, tag, "checksums.txt"), []byte(hex.EncodeToString(sum[:])+"  "+asset+"\n0000  gjetr-relay-darwin-arm64\n"), 0o644)
	}
	return &fakeRelease{dir: dir, home: home, env: []string{
		"HOME=" + home,
		"GJETR_RELAY_UNAME_S=Linux", "GJETR_RELAY_UNAME_M=x86_64",
		"GJETR_RELAY_API_URL=file://" + filepath.Join(dir, "releases.json"),
		"GJETR_RELAY_DOWNLOAD_URL=file://" + dir,
	}}
}

func (f *fakeRelease) installed(t *testing.T) string {
	t.Helper()
	p := filepath.Join(f.home, ".local/bin/gjetr-relay")
	st, err := os.Stat(p)
	if err != nil {
		return ""
	}
	if st.Mode().Perm() != 0o755 {
		t.Fatalf("mode %v", st.Mode())
	}
	out, _ := exec.Command(p).Output()
	return strings.TrimSpace(string(out))
}

func TestInstallPicksTheNewestRelayRelease(t *testing.T) {
	f := newFakeRelease(t, []string{"relay-v1.3.0", "relay-v1.2.0"}, false)
	out, err := runInstall(t, f.env)
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if got := f.installed(t); got != "relay-v1.3.0" {
		t.Fatalf("installed %q\n%s", got, out)
	}
	if !strings.Contains(out, filepath.Join(f.home, ".local/bin/gjetr-relay")) || !strings.Contains(out, "service install") {
		t.Fatal(out)
	}
}

func TestInstallPinnedVersionAndUpgrade(t *testing.T) {
	f := newFakeRelease(t, []string{"relay-v1.3.0", "relay-v1.2.0"}, false)
	if out, err := runInstall(t, append(f.env, "GJETR_RELAY_VERSION=1.2.0")); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if got := f.installed(t); got != "relay-v1.2.0" {
		t.Fatal(got)
	}
	if out, err := runInstall(t, f.env); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if got := f.installed(t); got != "relay-v1.3.0" {
		t.Fatal("upgrade:", got)
	}
}

func TestInstallRefusesABadChecksum(t *testing.T) {
	f := newFakeRelease(t, []string{"relay-v1.3.0"}, true)
	out, err := runInstall(t, f.env)
	if err == nil || !strings.Contains(out, "SHA-256 mismatch") {
		t.Fatalf("%v\n%s", err, out)
	}
	if f.installed(t) != "" {
		t.Fatal("installed despite the mismatch")
	}
}

func TestInstallRefusesABadPin(t *testing.T) {
	f := newFakeRelease(t, []string{"relay-v1.3.0"}, false)
	if out, err := runInstall(t, append(f.env, "GJETR_RELAY_VERSION=1.0/../../x")); err == nil {
		t.Fatal(out)
	}
}

func TestInstallWithNoRelayRelease(t *testing.T) {
	f := newFakeRelease(t, nil, false)
	if out, err := runInstall(t, f.env); err == nil || !strings.Contains(out, "no relay-v* release") {
		t.Fatalf("%v\n%s", err, out)
	}
}
