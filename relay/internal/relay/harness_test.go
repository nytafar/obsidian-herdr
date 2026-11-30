package relay

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
	"github.com/nytafar/obsidian-herdr/relay/internal/invites"
	"github.com/nytafar/obsidian-herdr/relay/internal/keys"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// Fake hc programs (package fakehc). Each appends its pid to the pids file,
// then behaves.
const (
	hcEcho = fakehc.Echo
	// hcBig answers its first line with BIG (69,000 bytes), then echoes.
	hcBig = fakehc.Big
	// hcExit exits after its first line.
	hcExit = fakehc.Exit3
	// hcStubborn ignores stdin EOF and SIGTERM; only SIGKILL ends it.
	hcStubborn = fakehc.Stubborn
)

func TestMain(m *testing.M) {
	fakehc.Main()
	os.Exit(m.Run())
}

type env struct {
	t      *testing.T
	dir    string
	srv    *Server
	url    string
	static noise.DHKey
	pids   string
	cancel context.CancelFunc
	done   chan error
	sock   string

	stopOnce sync.Once
}

type option func(*Server)

// start runs a relay on an ephemeral loopback port with the fake hc mode.
func start(t *testing.T, hcMode string, opts ...option) *env {
	t.Helper()
	dir := t.TempDir()
	pids := filepath.Join(dir, "pids")
	big := filepath.Join(dir, "big")
	if err := os.WriteFile(big, bigReply(), 0o600); err != nil {
		t.Fatal(err)
	}
	hcDir := filepath.Join(dir, "hc")
	if err := os.Mkdir(hcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	script := fakehc.Install(t, hcDir, fakehc.Conf{Mode: hcMode, PIDs: pids, Big: big})
	static, err := keys.LoadOrCreate(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv := &Server{
		Static:  static,
		Devices: devices.Open(dir),
		Invites: invites.NewBook(),
		Version: "1.0.0-test",
		Port:    0,
		Log:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		FindHC:  func() (string, error) { return script, nil },
	}
	if testing.Verbose() {
		srv.Log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	for _, o := range opts {
		o(srv)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	e := &env{t: t, dir: dir, srv: srv, url: "ws://" + ln.Addr().String() + "/", static: static, pids: pids, cancel: cancel, done: make(chan error, 1)}
	go func() { e.done <- srv.Serve(ctx, ln) }()

	e.sock = filepath.Join(shortTempDir(t), "c.sock")
	cln, err := ListenControl(e.sock)
	if err != nil {
		t.Fatal(err)
	}
	go srv.ServeControl(ctx, cln)

	t.Cleanup(func() {
		e.stop()
		for _, pid := range e.hcPIDs() {
			fakehc.Kill(pid)
		}
	})
	return e
}

// stop shuts the relay down and waits for Serve to return.
func (e *env) stop() {
	e.stopOnce.Do(func() {
		e.cancel()
		select {
		case <-e.done:
		case <-time.After(20 * time.Second):
			e.t.Error("Serve did not return within 20 s")
		}
	})
}

func bigReply() []byte {
	b := make([]byte, 69000)
	for i := range b {
		b[i] = byte('a' + i%26)
	}
	return b
}

// hcPIDs lists every fake hc started so far.
func (e *env) hcPIDs() []int {
	data, _ := os.ReadFile(e.pids)
	var out []int
	for _, f := range strings.Fields(string(data)) {
		if n, err := strconv.Atoi(f); err == nil {
			out = append(out, n)
		}
	}
	return out
}

func alive(pid int) bool { return fakehc.Alive(pid) }

// waitGone fails unless pid is gone within d.
func (e *env) waitGone(pid int, d time.Duration) {
	e.t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if !alive(pid) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	e.t.Fatalf("hc %d still running after %v", pid, d)
}

// waitPIDs waits until n fake hc processes have started.
func (e *env) waitPIDs(n int) []int {
	e.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if p := e.hcPIDs(); len(p) >= n {
			return p
		}
		time.Sleep(10 * time.Millisecond)
	}
	e.t.Fatalf("expected %d hc processes, have %v", n, e.hcPIDs())
	return nil
}

func (e *env) dial() *wsconn.Conn {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := client.Dial(ctx, e.url, nil)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { c.WS.CloseNow() }) //nolint:errcheck
	return c
}

// rawDial dials and returns the connection and its TCP socket, so a test
// can drop the TCP connection the way a killed client does.
func (e *env) rawDial() (*wsconn.Conn, net.Conn) {
	e.t.Helper()
	var mu sync.Mutex
	var tcp net.Conn
	hc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
		mu.Lock()
		tcp = c
		mu.Unlock()
		return c, err
	}}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := client.Dial(ctx, e.url, hc)
	if err != nil {
		e.t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	return c, tcp
}

type device struct {
	key noise.DHKey
	id  string
}

// pair makes an invite and pairs a new device key with it.
func (e *env) pair(name string) device {
	e.t.Helper()
	key, err := client.NewDeviceKey()
	if err != nil {
		e.t.Fatal(err)
	}
	inv, _, err := e.srv.Invites.Create(name)
	if err != nil {
		e.t.Fatal(err)
	}
	reply, paired, err := client.Pair(e.dial(), e.static.Public, key, inv.Secret, wire.Hello{Device: name, Client: "gjetr test"})
	if err != nil {
		e.t.Fatalf("pair: %v", err)
	}
	if !paired.Paired || paired.DeviceID != reply.DeviceID {
		e.t.Fatalf("pair: reply %+v, paired %+v", reply, paired)
	}
	return device{key: key, id: paired.DeviceID}
}

// open runs a session handshake for d.
func (e *env) open(d device) *client.Session {
	e.t.Helper()
	s, err := client.Open(e.dial(), e.static.Public, d.key, wire.Hello{Device: "x", Client: "gjetr test"})
	if err != nil {
		e.t.Fatalf("open: %v", err)
	}
	return s
}

// live opens a session against the echoing hc and makes sure hc runs: hc
// starts with the phone's first transport message.
func (e *env) live(d device) *client.Session {
	e.t.Helper()
	s := e.open(d)
	if err := s.Write([]byte("ping")); err != nil {
		e.t.Fatal(err)
	}
	if got := readN(e.t, s, 4); string(got) != "ping" {
		e.t.Fatalf("echo %q", got)
	}
	return s
}

// closeCode reads until the connection ends and returns its close code.
func closeCode(t *testing.T, c interface{ ReadMessage() ([]byte, error) }, within time.Duration) int {
	t.Helper()
	got := make(chan int, 1)
	go func() {
		for {
			if _, err := c.ReadMessage(); err != nil {
				got <- int(websocket.CloseStatus(err))
				return
			}
		}
	}()
	select {
	case code := <-got:
		return code
	case <-time.After(within):
		t.Fatalf("no close within %v", within)
		return 0
	}
}

// readN reads hc output until n bytes have arrived.
func readN(t *testing.T, s *client.Session, n int) []byte {
	t.Helper()
	var out []byte
	for len(out) < n {
		p, err := s.Read()
		if err != nil {
			t.Fatalf("read after %d of %d bytes: %v", len(out), n, err)
		}
		if len(p) == 0 {
			t.Fatal("relay sent an empty plaintext")
		}
		out = append(out, p...)
	}
	return out
}

func isClose(err error) bool {
	var ce websocket.CloseError
	return errors.As(err, &ce)
}

type wsconnConn = wsconn.Conn

// shortTempDir is a temporary directory with a short path: macOS's
// t.TempDir paths can pass the 104-byte limit of a Unix socket's path. On
// Windows the control socket is a pipe named after the path, so any will do.
func shortTempDir(t *testing.T) string {
	root := "/tmp"
	if runtime.GOOS == "windows" {
		root = ""
	}
	d, err := os.MkdirTemp(root, "gjr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}

// openOn runs a session handshake on an already dialled connection.
func openOn(t *testing.T, e *env, c *wsconn.Conn, d device) *client.Session {
	t.Helper()
	s, err := client.Open(c, e.static.Public, d.key, wire.Hello{Device: "x", Client: "gjetr test"})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	return s
}

// clientOpen tries a session handshake and returns its error, for refusals.
func clientOpen(e *env, d device) (*client.Session, error) {
	return client.Open(e.dial(), e.static.Public, d.key, wire.Hello{Device: "x", Client: "gjetr test"})
}

// devicesStoreFor opens the same devices.json as another process would.
func devicesStoreFor(e *env) *devices.Store { return devices.Open(e.dir) }
