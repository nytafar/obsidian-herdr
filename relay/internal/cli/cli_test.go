package cli

import (
	"bytes"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

func testEnv(t *testing.T, f *runner.Fake) (Env, *bytes.Buffer, *bytes.Buffer, string) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("GJETR_RELAY_HOME", dir)
	// A short path that nothing listens on (macOS caps socket paths at 104 bytes).
	t.Setenv("GJETR_RELAY_SOCKET", "/tmp/gjr-no-daemon-"+strconv.Itoa(os.Getpid())+".sock")
	t.Setenv("PATH", "/nonexistent")
	var out, errb bytes.Buffer
	if f == nil {
		f = &runner.Fake{}
	}
	return Env{Stdout: &out, Stderr: &errb, R: f, GOOS: "linux", Home: t.TempDir(), Exe: "/x/gjetr-relay", UID: 1000, User: "lasse", Hostname: "oma.lan", Version: "1.0.0"}, &out, &errb, dir
}

func run(env Env, args ...string) int { return Run(args, env) }

func TestVersionJSON(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	if rc := run(env, "version", "--json"); rc != 0 {
		t.Fatal(rc)
	}
	if got := strings.TrimSpace(out.String()); got != `{"relay":"gjetr-relay","version":"1.0.0","protocols":[1,2]}` {
		t.Fatal(got)
	}
}

func TestErrorShape(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	if rc := run(env, "--json", "nope"); rc != 1 {
		t.Fatal(rc)
	}
	var e struct {
		Error struct{ Code, Message string }
	}
	if err := json.Unmarshal(out.Bytes(), &e); err != nil || e.Error.Code != "bad_usage" || e.Error.Message == "" {
		t.Fatalf("%s", out)
	}
}

func TestPairNeedsAPublishedRelayOrURL(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	if rc := run(env, "pair", "--name", "Pixel", "--json"); rc != 1 || !strings.Contains(out.String(), `"code":"not_published"`) {
		t.Fatalf("%d %s", rc, out)
	}
}

func TestPairNeedsTheDaemon(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	if rc := run(env, "pair", "--name", "Pixel", "--url", "wss://oma.x.ts.net:18767/", "--json"); rc != 1 || !strings.Contains(out.String(), `"code":"daemon_not_running"`) {
		t.Fatalf("%d %s", rc, out)
	}
}

func TestPairRefusesBadInput(t *testing.T) {
	for _, args := range [][]string{
		{"pair", "--json"},
		{"pair", "--name", "a\nb", "--json"},
		{"pair", "--name", "P", "--url", "https://x/", "--json"},
		{"pair", "--name", "P", "extra", "--json"},
	} {
		env, out, _, _ := testEnv(t, nil)
		if rc := run(env, args...); rc != 1 || !strings.Contains(out.String(), `"code":"bad_usage"`) {
			t.Fatalf("%v: %d %s", args, rc, out)
		}
	}
}

func TestStatusWithoutDaemon(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	if rc := run(env, "status", "--json"); rc != 0 {
		t.Fatal(rc, out)
	}
	var st map[string]any
	json.Unmarshal(out.Bytes(), &st)
	if st["running"] != false || st["sessions"] != nil || st["public_key"] != nil || st["port"] != float64(18765) {
		t.Fatalf("%s", out)
	}
	hc := st["hc"].(map[string]any)
	if hc["found"] != false || hc["error"] == nil || hc["version"] != nil {
		t.Fatalf("%s", out)
	}
	for _, k := range []string{"version", "tailscale", "devices"} {
		if _, ok := st[k]; !ok {
			t.Fatalf("%s missing", k)
		}
	}
	// The order of keys follows spec section 8.
	if !strings.HasPrefix(out.String(), `{"version":"1.0.0","running":false,"port":18765,"public_key":null,"hc":{"found":false,"path":"",`) {
		t.Fatal(out)
	}
}

func TestDevicesAndRevokeWithoutDaemonUseTheFile(t *testing.T) {
	env, out, _, dir := testEnv(t, nil)
	store := devices.Open(dir)
	d, _ := store.Pair(bytes.Repeat([]byte{1}, 32), "Pixel", devices.NewID())
	if rc := run(env, "devices", "--json"); rc != 0 {
		t.Fatal(out)
	}
	if !strings.HasPrefix(out.String(), `{"devices":[{"id":"`+d.ID+`","name":"Pixel","public_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE","paired_at":"`) || !strings.Contains(out.String(), `"last_seen":null,"revoked_at":null,"sessions":0}]}`) {
		t.Fatal(out)
	}
	out.Reset()
	if rc := run(env, "revoke", d.ID, "--json"); rc != 0 {
		t.Fatal(out)
	}
	if !strings.HasPrefix(out.String(), `{"device":{"id":"`+d.ID+`"`) || !strings.HasSuffix(strings.TrimSpace(out.String()), `"sessions":0},"sessions_ended":0}`) {
		t.Fatal(out)
	}
	if _, err := store.Authorize(bytes.Repeat([]byte{1}, 32)); err != devices.ErrRevoked {
		t.Fatal(err)
	}
	out.Reset()
	if rc := run(env, "--json", "revoke", "d_000000000000"); rc != 1 || !strings.Contains(out.String(), `"code":"unknown_device"`) {
		t.Fatal(out)
	}
}

func TestEmptyDeviceListIsAnArray(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	run(env, "devices", "--json")
	if strings.TrimSpace(out.String()) != `{"devices":[]}` {
		t.Fatal(out)
	}
}

func TestServiceStatusJSON(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"loginctl show-user lasse -p Linger": runner.OK("Linger=yes\n"),
	}}
	env, out, _, _ := testEnv(t, f)
	if rc := run(env, "service", "status", "--json"); rc != 0 {
		t.Fatal(out)
	}
	unit, _ := json.Marshal(filepath.Join(env.Home, ".config", "systemd", "user", "gjetr-relay.service"))
	want := `{"manager":"systemd","installed":false,"enabled":false,"running":false,"unit_path":` + string(unit) + `,"linger":true}`
	if strings.TrimSpace(out.String()) != want {
		t.Fatal(out)
	}
}

func TestServiceInstallCarriesTheConfigDir(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"systemctl --user daemon-reload":               runner.OK(""),
		"systemctl --user enable gjetr-relay.service":  runner.OK(""),
		"systemctl --user restart gjetr-relay.service": runner.OK(""),
	}}
	env, stdout, _, dir := testEnv(t, f)
	if rc := run(env, "service", "install", "--json"); rc != 0 {
		t.Fatal(stdout)
	}
	if !strings.Contains(stdout.String(), `"installed":true`) {
		t.Fatal(stdout)
	}
	// systemd's quoting doubles a backslash (a Windows test machine's dir).
	if unit := (out{env: env}).svc(dir).UnitText(); !strings.Contains(unit, `Environment="GJETR_RELAY_HOME=`+strings.ReplaceAll(dir, `\`, `\\`)+`"`) {
		t.Fatal(unit)
	}
}

func TestTailscaleMissingJSON(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	if rc := run(env, "tailscale", "setup", "--json"); rc != 1 || !strings.Contains(out.String(), `"code":"tailscale_missing"`) {
		t.Fatal(rc, out)
	}
	out.Reset()
	if rc := run(env, "tailscale", "status", "--json"); rc != 0 || !strings.HasPrefix(out.String(), `{"installed":false,"running":false,"dns_name":null,"https_port":18765,"published":false,"url":null,"checks":[{"id":"installed","ok":false,`) {
		t.Fatal(rc, out)
	}
}

func TestDoctorShape(t *testing.T) {
	env, out, _, _ := testEnv(t, nil)
	run(env, "doctor", "--json")
	var d struct {
		OK     bool
		Checks []struct {
			ID      string
			OK      bool
			Message string
			Fix     *string
		}
	}
	if err := json.Unmarshal(out.Bytes(), &d); err != nil || d.OK || len(d.Checks) < 4 {
		t.Fatalf("%s", out)
	}
	for _, c := range d.Checks {
		if !c.OK && c.ID == "daemon" && (c.Fix == nil || *c.Fix != "gjetr-relay service install") {
			t.Fatalf("%+v", c)
		}
	}
}

func TestPairLink(t *testing.T) {
	link := PairLink("wss://oma.x.ts.net:18767/", "KKK", "SSS", "Lasse's S22+ phone", LinkHost{RuntimeID: "rt-1", HostLabel: "oma"})
	want := "obsidian://gjetr-pair?v=1&u=wss%3A%2F%2Foma.x.ts.net%3A18767%2F&k=KKK&s=SSS&n=Lasse%27s%20S22%2B%20phone&r=rt-1&h=oma"
	if link != want {
		t.Fatal(link)
	}
	u, _ := url.Parse(link)
	q := u.Query()
	if q.Get("n") != "Lasse's S22+ phone" || q.Get("u") != "wss://oma.x.ts.net:18767/" {
		t.Fatal(q)
	}
	if l := PairLink("wss://h:1/", "k", "s", "n", LinkHost{HostLabel: "h"}); strings.Contains(l, "&r=") || strings.Contains(l, "&p=") || strings.Contains(l, "&w=") {
		t.Fatal("empty field written: " + l)
	}
	full := PairLink("wss://h:1/", "k", "s", "n", LinkHost{HostLabel: "h", VaultPath: "/home/lasse/my vault", Space: "hvelv"})
	fu, _ := url.Parse(full)
	if fu.Query().Get("p") != "/home/lasse/my vault" || fu.Query().Get("w") != "hvelv" || strings.Contains(full, "+") {
		t.Fatal(full)
	}
}
