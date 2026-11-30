//go:build windows

package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
)

// The service on a real Task Scheduler: service install registers the
// task from its XML, starts it and the daemon answers; status and doctor
// read it; uninstall stops it and deletes the task. It replaces the task
// named gjetr-relay, so it runs only with GJETR_RELAY_TASK_TEST=1 (CI's
// Windows runner, a throwaway machine). A runner with no interactive logon
// cannot run an InteractiveToken task: then the start is logged and the
// rest skipped.
func TestWindowsServiceLive(t *testing.T) {
	if os.Getenv("GJETR_RELAY_TASK_TEST") != "1" {
		t.Skip("set GJETR_RELAY_TASK_TEST=1 to register the gjetr-relay task on this machine")
	}
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "gjetr-relay.exe")
	build := exec.Command("go", "build", "-ldflags", "-X main.version=9.9.9-task", "-o", bin, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	home := filepath.Join(tmp, "home")
	hcDir := filepath.Join(tmp, "hc")
	os.MkdirAll(home, 0o700)
	os.Mkdir(hcDir, 0o700)
	hc := fakehc.Install(t, hcDir, fakehc.Conf{Mode: fakehc.Echo})
	port := freePort(t)
	os.WriteFile(filepath.Join(home, "config.toml"), []byte("port = "+strconv.Itoa(port)+"\nhc_path = '"+hc+"'\n"), 0o600)
	env := append(os.Environ(), "GJETR_RELAY_HOME="+home)
	cli := func(args ...string) (map[string]any, string) {
		c := exec.Command(bin, append(args, "--json")...)
		c.Env = env
		out, _ := c.Output()
		var v map[string]any
		json.Unmarshal(out, &v)
		return v, string(out)
	}
	t.Cleanup(func() {
		if _, out := cli("service", "uninstall"); !strings.Contains(out, `"installed":false`) {
			t.Errorf("uninstall left the task: %s", out)
		}
	})

	st, out := cli("service", "install")
	t.Log("install:", out)
	def, err := exec.Command("schtasks", "/Query", "/TN", "gjetr-relay", "/XML").CombinedOutput()
	if err != nil {
		t.Fatalf("the task is not registered: %v\n%s", err, def)
	}
	text := strings.ReplaceAll(string(def), "\x00", "")
	// Task Scheduler stores the definition without its defaults:
	// LeastPrivilege and Enabled are left out, so the run level is checked
	// as "not highest".
	for _, want := range []string{"<LogonTrigger>", "<LogonType>InteractiveToken</LogonType>", "conhost.exe", "--headless", bin, "--home", home, "--log"} {
		if !strings.Contains(text, want) {
			t.Fatalf("task definition lacks %q:\n%s", want, text)
		}
	}
	if !strings.Contains(text, "<SecurityDescriptor>") {
		t.Fatalf("task registered without its security descriptor:\n%s", text)
	}
	if strings.Contains(text, "HighestAvailable") || strings.Contains(text, "<Enabled>false</Enabled>") {
		t.Fatalf("task elevated or disabled:\n%s", text)
	}
	if st["error"] != nil || st["running"] != true {
		t.Skipf("the task is registered but did not start here (no interactive logon?): %s", out)
	}
	if _, out := cli("status"); !strings.Contains(out, `"running":true`) || !strings.Contains(out, `"daemon_version":"9.9.9-task"`) {
		t.Fatalf("status: %s", out)
	}
	if _, out := cli("doctor"); !strings.Contains(out, `"id":"service","ok":true`) {
		t.Fatalf("doctor: %s", out)
	}
	logFile := filepath.Join(os.Getenv("LOCALAPPDATA"), "gjetr-relay", "gjetr-relay.log")
	if b, err := os.ReadFile(logFile); err != nil || !strings.Contains(string(b), "9.9.9-task") {
		t.Fatalf("the service's log %s: %v", logFile, err)
	}
	// Install again over the running daemon: stopped, then started anew.
	if st, out := cli("service", "install"); st["running"] != true {
		t.Fatalf("reinstall: %s", out)
	}
	if _, out := cli("service", "uninstall"); !strings.Contains(out, `"running":false`) {
		t.Fatalf("uninstall: %s", out)
	}
	time.Sleep(200 * time.Millisecond)
}
