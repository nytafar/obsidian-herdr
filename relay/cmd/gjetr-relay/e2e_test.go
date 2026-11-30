package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

func TestMain(m *testing.M) {
	fakehc.Main()
	os.Exit(m.Run())
}

// The built binary, end to end: serve with a fake hc, pair through the CLI's
// link, a session, revoke through the CLI, and a clean stop on SIGTERM.
func TestBinaryEndToEnd(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the binary")
	}
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "gjetr-relay")
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	build := exec.Command("go", "build", "-ldflags", "-X main.version=9.9.9-e2e", "-o", bin, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}

	home := filepath.Join(tmp, "home")
	pids := filepath.Join(tmp, "pids")
	hcDir := filepath.Join(tmp, "hc")
	os.Mkdir(hcDir, 0o700)
	hc := fakehc.Install(t, hcDir, fakehc.Conf{Mode: fakehc.Echo, PIDs: pids})
	port := freePort(t)
	os.MkdirAll(home, 0o700)
	// A TOML literal string: a Windows path's backslashes stay as they are.
	os.WriteFile(filepath.Join(home, "config.toml"), []byte("port = "+strconv.Itoa(port)+"\nhc_path = '"+hc+"'\n"), 0o600)
	// A short socket path: macOS caps them at 104 bytes. (On Windows the
	// control socket is a pipe named after this path.)
	sockRoot := "/tmp"
	if runtime.GOOS == "windows" {
		sockRoot = ""
	}
	sockDir, err := os.MkdirTemp(sockRoot, "gjr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "c.sock")
	env := append(os.Environ(), "GJETR_RELAY_HOME="+home, "GJETR_RELAY_SOCKET="+sock)

	daemon := exec.Command(bin, "serve")
	daemon.Env = env
	var logs strings.Builder
	daemon.Stderr = &logs
	if err := daemon.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- daemon.Wait() }()
	t.Cleanup(func() {
		daemon.Process.Kill()
		if t.Failed() {
			t.Log(logs.String())
		}
	})
	waitStatus(t, port)

	cli := func(args ...string) *exec.Cmd {
		c := exec.Command(bin, args...)
		c.Env = env
		return c
	}

	// pair --wait prints the invite, then the pairing.
	relayURL := "ws://127.0.0.1:" + strconv.Itoa(port) + "/"
	p := cli("pair", "--name", "Pixel", "--url", relayURL, "--runtime", "rt1", "--host-label", "oma", "--wait", "--json")
	stdout, _ := p.StdoutPipe()
	if err := p.Start(); err != nil {
		t.Fatal(err)
	}
	lines := bufio.NewScanner(stdout)
	if !lines.Scan() {
		t.Fatal("no invite line")
	}
	var inv struct {
		Event, Link, URL string
		DeviceName       string `json:"device_name"`
	}
	json.Unmarshal(lines.Bytes(), &inv)
	if inv.Event != "invite" || inv.URL != relayURL || inv.DeviceName != "Pixel" {
		t.Fatalf("%s", lines.Bytes())
	}
	if !strings.Contains(lines.Text(), `"public_key":"`) || !strings.Contains(lines.Text(), `"expires_at":"`) {
		t.Fatalf("%s", lines.Text())
	}
	link, _ := url.Parse(inv.Link)
	q := link.Query()
	if link.Scheme != "obsidian" || link.Host != "gjetr-pair" || q.Get("v") != "1" || q.Get("u") != relayURL || q.Get("n") != "Pixel" || q.Get("r") != "rt1" || q.Get("h") != "oma" {
		t.Fatalf("link %s", inv.Link)
	}
	relayPub, err := wire.DecodeKey(q.Get("k"))
	if err != nil {
		t.Fatal(err)
	}
	secret, err := wire.DecodeKey(q.Get("s"))
	if err != nil {
		t.Fatal(err)
	}

	key, _ := client.NewDeviceKey()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := client.Dial(ctx, relayURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, paired, err := client.Pair(c, relayPub, key, secret, wire.Hello{Device: "Pixel", Client: "gjetr e2e"})
	if err != nil {
		t.Fatal(err)
	}
	c.WS.CloseNow()
	if !lines.Scan() || !strings.HasPrefix(lines.Text(), `{"event":"paired","device":{"id":"`+paired.DeviceID+`","name":"Pixel"`) {
		t.Fatalf("second line %q", lines.Text())
	}
	if err := p.Wait(); err != nil {
		t.Fatal(err)
	}

	// pair --wait --watch-stdin: stdin closing, as when the desktop's ssh
	// goes away, ends the wait and cancels the link it printed.
	w := cli("pair", "--name", "Tab", "--url", relayURL, "--wait", "--watch-stdin", "--json")
	wIn, _ := w.StdinPipe()
	wOut, _ := w.StdoutPipe()
	if err := w.Start(); err != nil {
		t.Fatal(err)
	}
	wLines := bufio.NewScanner(wOut)
	if !wLines.Scan() {
		t.Fatal("no invite line")
	}
	var wInv struct{ Link string }
	json.Unmarshal(wLines.Bytes(), &wInv)
	wLink, _ := url.Parse(wInv.Link)
	wSecret, _ := wire.DecodeKey(wLink.Query().Get("s"))
	wIn.Close()
	if !wLines.Scan() || !strings.Contains(wLines.Text(), `"code":"cancelled"`) {
		t.Fatalf("after stdin closed: %q", wLines.Text())
	}
	w.Wait()
	wKey, _ := client.NewDeviceKey()
	wc, err := client.Dial(ctx, relayURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.Pair(wc, relayPub, wKey, wSecret, wire.Hello{Device: "Tab", Client: "gjetr e2e"}); err == nil {
		t.Fatal("a cancelled link still paired")
	}
	wc.WS.CloseNow()

	// A session through the daemon.
	c2, err := client.Dial(ctx, relayURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	s, err := client.Open(c2, relayPub, key, wire.Hello{Device: "Pixel", Client: "gjetr e2e"})
	if err != nil {
		t.Fatal(err)
	}
	s.Write([]byte("ping"))
	if got, err := s.Read(); err != nil || string(got) != "ping" {
		t.Fatalf("%q %v", got, err)
	}

	// status sees the session.
	out, err := cli("status", "--json").Output()
	if err != nil || !strings.Contains(string(out), `"running":true`) || !strings.Contains(string(out), `"sessions":1`) || !strings.Contains(string(out), `"devices":{"total":1,"active":1}`) {
		t.Fatalf("status %s %v", out, err)
	}

	// revoke through the CLI drops it with 4002.
	out, err = cli("revoke", paired.DeviceID, "--json").Output()
	if err != nil || !strings.HasSuffix(strings.TrimSpace(string(out)), `"sessions_ended":1}`) {
		t.Fatalf("revoke %s %v", out, err)
	}
	if _, err := s.Read(); websocket.CloseStatus(err) != wire.CloseRevoked {
		t.Fatalf("after revoke: %v", err)
	}

	// SIGTERM: a clean stop, no hc left, no control socket. Windows has no
	// SIGTERM to send: the control socket's stop, as service install uses.
	if runtime.GOOS == "windows" {
		if _, err := control.Call(sock, control.Request{Op: control.OpStop}); err != nil {
			t.Fatalf("stop: %v", err)
		}
	} else {
		daemon.Process.Signal(syscall.SIGTERM)
	}
	select {
	case err := <-exited:
		if err != nil {
			t.Fatalf("exit: %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("daemon did not stop")
	}
	data, _ := os.ReadFile(pids)
	for _, f := range strings.Fields(string(data)) {
		pid, _ := strconv.Atoi(f)
		if fakehc.Alive(pid) {
			t.Fatalf("hc %d left", pid)
		}
	}
	if _, err := os.Stat(sock); !os.IsNotExist(err) {
		t.Fatal("control socket left")
	}
	if _, err := control.Call(sock, control.Request{Op: control.OpStatus}); !errors.Is(err, control.ErrNotRunning) {
		t.Fatalf("control socket still answers: %v", err)
	}
	if strings.Contains(logs.String(), "ping") {
		t.Fatal("frame content in the log")
	}
}

func freePort(t *testing.T) int {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func waitStatus(t *testing.T, port int) {
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(port)); err == nil {
			c.Close()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("daemon did not listen")
}
