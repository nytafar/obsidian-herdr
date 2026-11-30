package cli

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/invites"
	"github.com/nytafar/obsidian-herdr/relay/internal/keys"
	"github.com/nytafar/obsidian-herdr/relay/internal/relay"
	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

const tsRunning = `{"BackendState":"Running","Self":{"DNSName":"oma.x.ts.net."},"CertDomains":["oma.x.ts.net"]}`

func tailscaleFake(serveStatus string) *runner.Fake {
	return &runner.Fake{
		Paths: map[string]string{"tailscale": "/usr/bin/tailscale"},
		Answers: map[string]runner.Result{
			"tailscale status --json":       runner.OK(tsRunning),
			"tailscale debug prefs":         runner.OK(`{"OperatorUser":"lasse"}`),
			"tailscale serve status --json": runner.OK(serveStatus),
		},
	}
}

// sockRoot is where a short socket path goes: /tmp, as macOS caps Unix
// socket paths at 104 bytes; anywhere on Windows, where the control socket
// is a pipe named after the path.
func sockRoot() string {
	if runtime.GOOS == "windows" {
		return ""
	}
	return "/tmp"
}

// startDaemon answers the control socket as a daemon run with serve --port.
func startDaemon(t *testing.T, dir string, port int) {
	t.Helper()
	startDaemonAt(t, dir, port, "1.0.0")
}

func startDaemonAt(t *testing.T, dir string, port int, version string) {
	t.Helper()
	sockDir, err := os.MkdirTemp(sockRoot(), "gjr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "c.sock")
	t.Setenv("GJETR_RELAY_SOCKET", sock)
	static, err := keys.LoadOrCreate(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv := &relay.Server{Static: static, Devices: devices.Open(dir), Invites: invites.NewBook(), Version: version, Port: port, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ln, err := relay.ListenControl(sock)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go srv.ServeControl(ctx, ln)
}

// serve --port 18767 with the default config: publication is of the port
// the daemon listens on, on the same HTTPS port, never the config's 18765.
func TestTailscaleSetupPublishesTheRunningDaemonsPort(t *testing.T) {
	f := tailscaleFake("{}")
	f.Answers["tailscale serve --bg --https=18767 http://127.0.0.1:18767"] = runner.OK("")
	env, out, _, dir := testEnv(t, f)
	startDaemon(t, dir, 18767)
	run(env, "tailscale", "setup", "--json")
	if !contains(f.Joined(), "tailscale serve --bg --https=18767 http://127.0.0.1:18767") {
		t.Fatalf("calls %v\n%s", f.Joined(), out)
	}
}

func TestStatusLooksForTheRunningDaemonsPort(t *testing.T) {
	ours := `{"TCP":{"18767":{"HTTPS":true}},"Web":{"oma.x.ts.net:18767":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:18767"}}}}}`
	env, out, _, dir := testEnv(t, tailscaleFake(ours))
	startDaemon(t, dir, 18767)
	if rc := run(env, "status", "--json"); rc != 0 || !strings.Contains(out.String(), `"port":18767`) || !strings.Contains(out.String(), `"published":true`) {
		t.Fatalf("%d %s", rc, out)
	}
}

// The suggested fix for a taken port publishes on the next one; pair and
// status find it there afterwards.
func TestAPublicationOnTheSuggestedPortIsFound(t *testing.T) {
	elsewhere := `{"TCP":{"18765":{"HTTPS":true},"18766":{"HTTPS":true}},"Web":{"oma.x.ts.net:18765":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:9999"}}},"oma.x.ts.net:18766":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:18765"}}}}}`
	env, out, _, dir := testEnv(t, tailscaleFake(elsewhere))
	startDaemon(t, dir, 18765)
	if rc := run(env, "pair", "--name", "Pixel", "--json"); rc != 0 || !strings.Contains(out.String(), `"url":"wss://oma.x.ts.net:18766/"`) {
		t.Fatalf("%d %s", rc, out)
	}
}

// After an upgrade the binary is new and the daemon still the old one:
// status says both, and doctor says to restart it.
func TestStatusAndDoctorSayTheDaemonRunsAnOlderVersion(t *testing.T) {
	env, out, _, dir := testEnv(t, nil)
	startDaemonAt(t, dir, 18765, "0.9.0")
	if rc := run(env, "status", "--json"); rc != 0 || !strings.Contains(out.String(), `"version":"1.0.0"`) || !strings.Contains(out.String(), `"daemon_version":"0.9.0"`) {
		t.Fatalf("%d %s", rc, out)
	}
	out.Reset()
	run(env, "doctor", "--json")
	if !strings.Contains(out.String(), `{"id":"daemon_version","ok":false,`) {
		t.Fatal(out)
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
