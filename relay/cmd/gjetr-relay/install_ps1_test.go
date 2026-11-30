package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// install.ps1, offline: the asset name per architecture, picking the newest
// relay-v* release, the pin, the upgrade over a binary in use (moved aside),
// and the checksum refusal. Downloads come from a local HTTP server. Runs
// where PowerShell is: Windows PowerShell on Windows, pwsh elsewhere when
// installed (GitHub's runners have it).

func powershell(t *testing.T) string {
	t.Helper()
	for _, name := range []string{"powershell", "pwsh"} {
		if runtime.GOOS != "windows" && name == "powershell" {
			continue
		}
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	t.Skip("no PowerShell")
	return ""
}

const ps1 = "../../install.ps1"

func runPS1(t *testing.T, env []string) (string, error) {
	t.Helper()
	cmd := exec.Command(powershell(t), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1)
	cmd.Env = append(os.Environ(), append([]string{"GJETR_RELAY_INSTALL_TEST=1"}, env...)...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func TestInstallPS1AssetNames(t *testing.T) {
	for in, want := range map[string]string{"AMD64": "gjetr-relay-windows-amd64.exe", "ARM64": "gjetr-relay-windows-arm64.exe"} {
		out, err := runPS1(t, []string{"GJETR_RELAY_PRINT_ASSET=1", "GJETR_RELAY_ARCH=" + in})
		if err != nil || strings.TrimSpace(out) != want {
			t.Fatalf("%s: %q %v", in, out, err)
		}
	}
	if out, err := runPS1(t, []string{"GJETR_RELAY_PRINT_ASSET=1", "GJETR_RELAY_ARCH=x86"}); err == nil || !strings.Contains(out, "unsupported architecture") {
		t.Fatalf("x86 accepted: %s", out)
	}
}

type psRelease struct {
	home string
	env  []string
}

func newPSRelease(t *testing.T, tags []string, corrupt bool) *psRelease {
	t.Helper()
	powershell(t)
	files := map[string][]byte{}
	var rel strings.Builder
	rel.WriteString("[")
	for i, tag := range append([]string{"0.8.0-beta.11"}, tags...) {
		if i > 0 {
			rel.WriteString(",")
		}
		rel.WriteString(`{"url":"x","tag_name":"` + tag + `","name":"` + tag + `","prerelease":true}`)
	}
	rel.WriteString("]")
	files["/releases"] = []byte(rel.String())
	asset := "gjetr-relay-windows-amd64.exe"
	for _, tag := range tags {
		body := []byte("binary " + tag)
		files["/download/"+tag+"/"+asset] = body
		sum := sha256.Sum256(body)
		if corrupt {
			sum[0] ^= 1
		}
		files["/download/"+tag+"/checksums.txt"] = []byte(hex.EncodeToString(sum[:]) + "  " + asset + "\n0000  gjetr-relay-linux-amd64\n")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if b, ok := files[r.URL.Path]; ok {
			w.Write(b)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	home := t.TempDir()
	return &psRelease{home: home, env: []string{
		"USERPROFILE=" + home,
		"GJETR_RELAY_ARCH=AMD64",
		"GJETR_RELAY_API_URL=" + srv.URL + "/releases",
		"GJETR_RELAY_DOWNLOAD_URL=" + srv.URL + "/download",
	}}
}

func (f *psRelease) target() string { return filepath.Join(f.home, ".local", "bin", "gjetr-relay.exe") }

func (f *psRelease) installed() string {
	b, err := os.ReadFile(f.target())
	if err != nil {
		return ""
	}
	return string(b)
}

func TestInstallPS1PicksTheNewestRelayRelease(t *testing.T) {
	f := newPSRelease(t, []string{"relay-v1.3.0", "relay-v1.2.0"}, false)
	out, err := runPS1(t, f.env)
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if got := f.installed(); got != "binary relay-v1.3.0" {
		t.Fatalf("installed %q\n%s", got, out)
	}
	if !strings.Contains(out, f.target()) || !strings.Contains(out, "service install") {
		t.Fatal(out)
	}
}

func TestInstallPS1PinnedVersionThenUpgradeMovesTheOldOneAside(t *testing.T) {
	f := newPSRelease(t, []string{"relay-v1.3.0", "relay-v1.2.0"}, false)
	if out, err := runPS1(t, append(f.env, "GJETR_RELAY_VERSION=1.2.0")); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if got := f.installed(); got != "binary relay-v1.2.0" {
		t.Fatal(got)
	}
	// The binary in use: held open as Windows' loader holds a running
	// program (read and delete shared, write not), so it can be renamed but
	// not written over.
	release := holdAsRunning(t, f.target())
	out, err := runPS1(t, f.env)
	release()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if got := f.installed(); got != "binary relay-v1.3.0" {
		t.Fatal("upgrade:", got)
	}
	if b, _ := os.ReadFile(f.target() + ".old"); string(b) != "binary relay-v1.2.0" {
		t.Fatalf("moved aside: %q", b)
	}
}

func TestInstallPS1RefusesABadChecksum(t *testing.T) {
	f := newPSRelease(t, []string{"relay-v1.3.0"}, true)
	out, err := runPS1(t, f.env)
	if err == nil || !strings.Contains(out, "SHA-256 mismatch") {
		t.Fatalf("%v\n%s", err, out)
	}
	if f.installed() != "" {
		t.Fatal("installed despite the mismatch")
	}
}

func TestInstallPS1RefusesABadPin(t *testing.T) {
	f := newPSRelease(t, []string{"relay-v1.3.0"}, false)
	if out, err := runPS1(t, append(f.env, "GJETR_RELAY_VERSION=1.0/../../x")); err == nil {
		t.Fatal(out)
	}
}

func TestInstallPS1WithNoRelayRelease(t *testing.T) {
	f := newPSRelease(t, nil, false)
	if out, err := runPS1(t, f.env); err == nil || !strings.Contains(out, "no relay-v* release") {
		t.Fatalf("%v\n%s", err, out)
	}
}
