//go:build !windows

package relay

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// Codex pipes: a pipe to a managed Codex App Server's socket, opened only
// for a binding the relay verified on its own core.

const binding = "0f1e2d3c-4b5a-4697-8899-aabbccddeeff"

// appServer is a stand-in App Server: a Unix socket that echoes, in the
// managed socket folder under dir.
type appServer struct {
	t    *testing.T
	dir  string // the managed socket folder
	path string
	ln   net.Listener

	mu    sync.Mutex
	conns []net.Conn
	eofs  int // connections the relay's side ended
}

func newAppServer(t *testing.T, gen string) *appServer {
	t.Helper()
	dir := filepath.Join(shortTempDir(t), "gjetr", "codex")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	a := &appServer{t: t, dir: dir, path: filepath.Join(dir, binding+"."+gen+".sock")}
	ln, err := net.Listen("unix", a.path)
	if err != nil {
		t.Fatal(err)
	}
	a.ln = ln
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			a.mu.Lock()
			a.conns = append(a.conns, c)
			a.mu.Unlock()
			go func() {
				io.Copy(c, c) //nolint:errcheck
				a.mu.Lock()
				a.eofs++
				a.mu.Unlock()
			}()
		}
	}()
	return a
}

func (a *appServer) accepted() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.conns)
}

func (a *appServer) ended() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.eofs
}

// hangUp closes every connection from the App Server's side.
func (a *appServer) hangUp() {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, c := range a.conns {
		c.Close()
	}
}

// term is a terminal as terminal.list reports it.
func term(address, state string, labels map[string]string) map[string]any {
	return map[string]any{"address": address, "state": state, "labels": labels, "argv": []string{"codex"}}
}

func serverLabels(gen, sock string) map[string]string {
	return map[string]string{
		labelCodex: binding, labelCodexRole: "server", labelCodexGen: gen, labelCodexSock: sock,
		"gjetr.codex.scope": "space:x", "gjetr.codex.thread": "th-1",
	}
}

// listCore answers terminal.list with terminals, which the test may change.
func listCore(terminals *[]map[string]any, mu *sync.Mutex) *fakeCore {
	return &fakeCore{result: func(method string, _ json.RawMessage) string {
		mu.Lock()
		defer mu.Unlock()
		b, _ := json.Marshal(map[string]any{"terminals": *terminals, "hidden_finished": 0})
		return string(b)
	}}
}

// codexEnv is a relay whose core lists one live App Server of binding at
// generation 1, labelled with its socket, and that socket.
type codexEnv struct {
	*env
	app       *appServer
	mu        sync.Mutex
	terminals []map[string]any
}

func startCodex(t *testing.T, opts ...option) *codexEnv {
	t.Helper()
	c := &codexEnv{app: newAppServer(t, "1")}
	c.terminals = []map[string]any{
		term("t1", "live", serverLabels("1", c.app.path)),
		term("t2", "live", map[string]string{labelCodex: binding, labelCodexRole: "tui", labelCodexGen: "1"}),
		term("t3", "live", nil),
	}
	all := append([]option{withCore(listCore(&c.terminals, &c.mu)), func(s *Server) { s.CodexDirs = []string{"/nonexistent/gjetr/codex", c.app.dir} }}, opts...)
	c.env = start(t, hcEcho, all...)
	return c
}

func (c *codexEnv) set(terminals ...map[string]any) {
	c.mu.Lock()
	c.terminals = terminals
	c.mu.Unlock()
}

func codexOpen(n int, b string, gen int64) map[string]any {
	return h(wire.TCodexOpen, "pipe", n, "binding", b, "gen", gen)
}

func TestACodexPipeCarriesBytesToAVerifiedAppServerAndBack(t *testing.T) {
	c := startCodex(t)
	p := c.live2(c.pair("Pixel"))
	if !slices.Contains(p.s.Reply.Caps, wire.CapCodex) {
		t.Fatalf("caps %v lack codex", p.s.Reply.Caps)
	}
	p.openPipe(1) // an hc pipe beside it
	p.ctl(codexOpen(2, binding, 1))
	p.got(wire.TPipeOpened, byPipe(2))
	p.write(2, "GET / HTTP/1.1\r\n\r\n")
	if got := p.pipe(2, 18); got != "GET / HTTP/1.1\r\n\r\n" {
		t.Fatalf("pipe 2 got %q", got)
	}
	big := strings.Repeat("y", 200_000)
	p.write(2, big)
	if got := p.pipe(2, len(big)); got != big {
		t.Fatal("a large write did not come back whole")
	}
	p.write(1, "hc\n")
	if got := p.pipe(1, 3); got != "hc\n" {
		t.Fatalf("pipe 1 got %q", got)
	}
	// The App Server hangs up: the pipe ends, the socket and pipe 1 stay.
	c.app.hangUp()
	m := p.got(wire.TPipeClosed, byPipe(2))
	if m.Header.Code != wire.CloseCodexEnded {
		t.Fatalf("code %d (%s), want 4012", m.Header.Code, m.Header.Reason)
	}
	p.alive2()
	p.write(1, "still\n")
	if got := p.pipe(1, 6); got != "still\n" {
		t.Fatalf("pipe 1 got %q", got)
	}
}

func TestPipeCloseAndTheSocketsEndCloseTheAppServerConnection(t *testing.T) {
	c := startCodex(t)
	p := c.live2(c.pair("Pixel"))
	p.ctl(codexOpen(1, binding, 1))
	p.got(wire.TPipeOpened, byPipe(1))
	p.ctl(h(wire.TPipeClose, "pipe", 1))
	if m := p.got(wire.TPipeClosed, byPipe(1)); m.Header.Code != wire.CloseNormal {
		t.Fatalf("code %d", m.Header.Code)
	}
	waitFor(t, 3*time.Second, "the App Server's side ended", func() bool { return c.app.ended() == 1 })
	// The number is free again, for another Codex pipe.
	p.ctl(codexOpen(1, binding, 1))
	p.got(wire.TPipeOpened, byPipe(1))
	waitFor(t, 3*time.Second, "a second connection", func() bool { return c.app.accepted() == 2 })
	p.ws.WS.CloseNow() //nolint:errcheck
	waitFor(t, 3*time.Second, "the App Server's side ended", func() bool { return c.app.ended() == 2 })
	waitNoSessions(t, c.env, 3*time.Second)
}

func TestRevokingTheDeviceEndsItsCodexPipes(t *testing.T) {
	c := startCodex(t)
	d := c.pair("Pixel")
	p := c.live2(d)
	p.ctl(codexOpen(3, binding, 1))
	p.got(wire.TPipeOpened, byPipe(3))
	if _, err := control.Call(c.sock, control.Request{Op: control.OpRevoke, ID: d.id}); err != nil {
		t.Fatal(err)
	}
	if code := p.code(); code != wire.CloseRevoked {
		t.Fatalf("close %d, want 4002", code)
	}
	waitFor(t, 3*time.Second, "the App Server's side ended", func() bool { return c.app.ended() == 1 })
}

func TestACodexOpenIsRefusedUnlessTheRelayCanVerifyIt(t *testing.T) {
	c := startCodex(t)
	app := c.app
	other := filepath.Join(filepath.Dir(app.dir), "elsewhere", binding+".1.sock")
	server := func(gen, state, sock string) map[string]any { return term("t1", state, serverLabels(gen, sock)) }
	plain := filepath.Join(app.dir, "plain")
	if err := os.WriteFile(plain, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name      string
		terminals []map[string]any
		binding   string
		gen       int64
		kind      string
	}{
		{"an unknown binding", nil, "0aaaaaaa-0000-4000-8000-000000000000", 1, wire.CodexNotFound},
		{"a plain terminal", []map[string]any{term("t1", "live", map[string]string{"herdr.agent": "codex"})}, binding, 1, wire.CodexNotFound},
		{"only its TUI", []map[string]any{term("t2", "live", map[string]string{labelCodex: binding, labelCodexRole: "tui", labelCodexGen: "1", labelCodexSock: app.path})}, binding, 1, wire.CodexNotFound},
		{"another machine's", []map[string]any{term("asher/t1", "live", serverLabels("1", app.path))}, binding, 1, wire.CodexRemote},
		{"an older generation", []map[string]any{server("1", "live", app.path), term("t9", "live", serverLabels("2", filepath.Join(app.dir, binding+".2.sock")))}, binding, 1, wire.CodexStale},
		{"a generation not started", []map[string]any{server("1", "live", app.path)}, binding, 2, wire.CodexStale},
		{"an ended App Server", []map[string]any{server("1", "finished", app.path)}, binding, 1, wire.CodexStale},
		{"two claims", []map[string]any{server("1", "live", app.path), term("t8", "live", serverLabels("1", app.path))}, binding, 1, wire.CodexNotManaged},
		{"a socket outside the managed folders", []map[string]any{server("1", "live", other)}, binding, 1, wire.CodexNotManaged},
		{"a socket of another name", []map[string]any{server("1", "live", filepath.Join(app.dir, "x.1.sock"))}, binding, 1, wire.CodexNotManaged},
		{"a relative socket", []map[string]any{server("1", "live", binding+".1.sock")}, binding, 1, wire.CodexNotManaged},
		{"a malformed binding", nil, "../../etc", 1, wire.CodexBadTarget},
		{"generation 0", nil, binding, 0, wire.CodexBadTarget},
	}
	p := c.live2(c.pair("Pixel"))
	for _, tc := range cases {
		c.set(tc.terminals...)
		p.ctl(codexOpen(1, tc.binding, tc.gen))
		m := p.got(wire.TPipeClosed, byPipe(1))
		if m.Header.Code != wire.CloseCodexRefused || m.Header.Kind != tc.kind {
			t.Errorf("%s: code %d kind %q (%s), want 4013 %s", tc.name, m.Header.Code, m.Header.Kind, m.Header.Reason, tc.kind)
		}
	}
	p.none(wire.TPipeOpened)
	if n := app.accepted(); n != 0 {
		t.Fatalf("the App Server was dialled %d times", n)
	}
	// A path from the phone is never used: the field is not read.
	c.set(server("1", "live", app.path))
	p.ctl(h(wire.TCodexOpen, "pipe", 1, "binding", binding, "gen", 1, "path", plain, "sock", plain))
	p.got(wire.TPipeOpened, byPipe(1))
	waitFor(t, 3*time.Second, "the App Server dialled", func() bool { return app.accepted() == 1 })
	p.alive2()
}

func TestACodexSocketThatIsNotAPrivateSocketIsRefused(t *testing.T) {
	c := startCodex(t)
	p := c.live2(c.pair("Pixel"))
	gen2 := filepath.Join(c.app.dir, binding+".2.sock")
	c.set(term("t1", "live", serverLabels("2", gen2)))
	expect := func(kind string) {
		t.Helper()
		p.ctl(codexOpen(1, binding, 2))
		if m := p.got(wire.TPipeClosed, byPipe(1)); m.Header.Code != wire.CloseCodexRefused || m.Header.Kind != kind {
			t.Fatalf("code %d kind %q (%s), want %s", m.Header.Code, m.Header.Kind, m.Header.Reason, kind)
		}
	}
	expect(wire.CodexUnreachable) // missing
	if err := os.WriteFile(gen2, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	expect(wire.CodexNotManaged) // a regular file
	os.Remove(gen2)
	// Links, as Codex 0.174.0 makes the path: one hop, to a socket in a private folder.
	link := func(target string) {
		t.Helper()
		os.Remove(gen2)
		if err := os.Symlink(target, gen2); err != nil {
			t.Fatal(err)
		}
	}
	link("relative.sock")
	expect(wire.CodexNotManaged)
	link(filepath.Join(c.app.dir, "plain"))
	if err := os.WriteFile(filepath.Join(c.app.dir, "plain"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	expect(wire.CodexNotManaged) // a link to a regular file
	hop := filepath.Join(c.app.dir, "hop")
	if err := os.Symlink(c.app.path, hop); err != nil {
		t.Fatal(err)
	}
	link(hop)
	expect(wire.CodexNotManaged) // a link to a link
	open := filepath.Join(filepath.Dir(c.app.dir), "open")
	if err := os.Mkdir(open, 0o777); err != nil {
		t.Fatal(err)
	}
	os.Chmod(open, 0o777) //nolint:errcheck // past the umask
	elsewhere, err := net.Listen("unix", filepath.Join(open, "s.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer elsewhere.Close()
	link(filepath.Join(open, "s.sock"))
	expect(wire.CodexNotManaged) // a link into a folder others can write to
	link(c.app.path)
	p.ctl(codexOpen(1, binding, 2))
	p.got(wire.TPipeOpened, byPipe(1)) // a link to a socket in a private folder
	waitFor(t, 3*time.Second, "the App Server dialled through the link", func() bool { return c.app.accepted() == 1 })
	p.ctl(h(wire.TPipeClose, "pipe", 1))
	p.got(wire.TPipeClosed, byPipe(1))
	os.Remove(gen2)
	ln, err := net.Listen("unix", gen2)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if err := os.Chmod(c.app.dir, 0o770); err != nil {
		t.Fatal(err)
	}
	expect(wire.CodexNotManaged) // a folder others may write to
	if err := os.Chmod(c.app.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	// A killed App Server leaves its socket file with nobody listening.
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	expect(wire.CodexUnreachable)
	p.alive2()
}

func TestACoreThatCannotBeAskedRefusesCodexPipes(t *testing.T) {
	c := startCodex(t, func(s *Server) {
		s.StartCore = (&fakeCore{result: func(string, json.RawMessage) string { return `"not a list"` }}).start
	})
	p := c.live2(c.pair("Pixel"))
	p.ctl(codexOpen(1, binding, 1))
	if m := p.got(wire.TPipeClosed, byPipe(1)); m.Header.Kind != wire.CodexUnavailable {
		t.Fatalf("kind %q, want unavailable", m.Header.Kind)
	}
}

func TestAPipeClosedWhileItsCheckRunsIsNeverOpened(t *testing.T) {
	release := make(chan struct{})
	var c *codexEnv
	slow := &fakeCore{result: func(method string, params json.RawMessage) string {
		<-release
		return listCore(&c.terminals, &c.mu).result(method, params)
	}}
	c = startCodex(t, withCore(slow))
	p := c.live2(c.pair("Pixel"))
	p.ctl(codexOpen(1, binding, 1))
	p.ctl(h(wire.TPipeClose, "pipe", 1))
	if m := p.got(wire.TPipeClosed, byPipe(1)); m.Header.Code != wire.CloseNormal {
		t.Fatalf("code %d", m.Header.Code)
	}
	close(release)
	// The check still dials what it verified, and drops the connection at once.
	waitFor(t, 3*time.Second, "the check's connection dropped", func() bool { return c.app.accepted() == 1 && c.app.ended() == 1 })
	p.alive2()
	p.none(wire.TPipeOpened)
	if n := p.count(wire.TPipeClosed); n != 1 {
		t.Fatalf("%d pipe.closed", n)
	}
}

func TestCodexOpenOnAnOpenPipeIsAProtocolError(t *testing.T) {
	c := startCodex(t)
	p := c.live2(c.pair("Pixel"))
	p.openPipe(1)
	p.ctl(codexOpen(1, binding, 1))
	if code := p.code(); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestCodexPipesAreNotOfferedWhenTurnedOffOrWithNowhereToLook(t *testing.T) {
	for name, opt := range map[string]option{
		"off":     func(s *Server) { s.NoCodex = true },
		"no dirs": func(s *Server) { s.CodexDirs = nil },
	} {
		t.Run(name, func(t *testing.T) {
			c := startCodex(t, opt)
			p := c.live2(c.pair("Pixel"))
			if slices.Contains(p.s.Reply.Caps, wire.CapCodex) {
				t.Fatalf("caps %v offer codex", p.s.Reply.Caps)
			}
			p.ctl(codexOpen(1, binding, 1))
			if m := p.got(wire.TUnsupported, nil); m.Header.Of != wire.TCodexOpen {
				t.Fatalf("unsupported of %q", m.Header.Of)
			}
			p.alive2()
			if c.app.accepted() != 0 {
				t.Fatal("the App Server was dialled")
			}
		})
	}
}

func TestCodexDirsFollowTheManagedRules(t *testing.T) {
	env := map[string]string{"XDG_RUNTIME_DIR": "/run/user/1000"}
	dirs := CodexDirs("/home/me", func(k string) string { return env[k] })
	if dirs[0] != "/run/user/1000/gjetr/codex" || !slices.Contains(dirs, "/home/me/.cache/gjetr/codex") {
		t.Fatalf("dirs %v", dirs)
	}
	for _, d := range CodexDirs("relative", func(string) string { return "also/relative" }) {
		if !filepath.IsAbs(d) {
			t.Fatalf("a relative folder %q", d)
		}
	}
}

func TestARevokeBeforeTheFirstMessageEndsTheSocket(t *testing.T) {
	e := start(t, hcEcho, withCore(&fakeCore{}))
	d := e.pair("Pixel")
	early := &wire.Early{Calls: []wire.Call{{ID: raw(`"l"`), Method: "terminal.list"}}}
	p := e.open2(d, hello2(1, early))
	p.got(wire.TCallResult, byID(`"l"`))
	// The phone has not sent a transport message: the session is not
	// registered yet, and a revoke must still end it.
	if _, err := control.Call(e.sock, control.Request{Op: control.OpRevoke, ID: d.id}); err != nil {
		t.Fatal(err)
	}
	if code := p.code(); code != wire.CloseRevoked {
		t.Fatalf("close %d, want 4002", code)
	}
}

func TestClosingAndReopeningACheckingPipeCannotPileUpChecks(t *testing.T) {
	release := make(chan struct{})
	var started atomic.Int32
	var c *codexEnv
	slow := &fakeCore{result: func(method string, params json.RawMessage) string {
		started.Add(1)
		<-release
		return listCore(&c.terminals, &c.mu).result(method, params)
	}}
	c = startCodex(t, withCore(slow))
	p := c.live2(c.pair("Pixel"))
	// Open and close pipe 1 again and again while every check hangs.
	for i := 0; i < 20; i++ {
		p.ctl(codexOpen(1, binding, 1))
		p.ctl(h(wire.TPipeClose, "pipe", 1))
	}
	p.ping()
	p.got(wire.TPipeClosed, func(m client.Message) bool { return m.Header.Code == wire.CloseTooMany })
	if n := c.srv.MaxPipes * 2; int(started.Load()) > n {
		t.Fatalf("%d checks queued on the core, at most %d", started.Load(), n)
	}
	close(release)
	p.alive2()
}
