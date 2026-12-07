package relay

// Codex pipes (capability codex): a pipe whose far end is the Unix socket of
// a managed Codex agent's App Server (ADR-0022), not an `hc connect`. The
// phone names the agent by its binding id and its App Server's generation,
// never by a path. The relay checks on its own core connection that a live
// App Server terminal of that binding and generation runs on this machine,
// builds the socket path itself from the managed rules (the plugin's
// src/codex/managed.ts: <dir>/<binding>.<gen>.sock, dir from the host's
// environment), checks that the label names that path and that the path is
// a socket of this user's in a folder only this user can write, and dials
// it. The bytes are untouched both ways: the phone speaks the WebSocket
// upgrade and frames itself, as it would through `codex app-server proxy`.
//
// Nothing here gives a paired phone more than hc does, apart from the bytes
// of an App Server socket the relay verified: hc already lets a phone run
// any command as this user.

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// The labels managed Codex writes on its App Server's terminal.
const (
	labelCodex     = "gjetr.codex"
	labelCodexRole = "gjetr.codex.role"
	labelCodexGen  = "gjetr.codex.gen"
	labelCodexSock = "gjetr.codex.sock"
)

// codexDialTimeout bounds the dial of a verified socket.
const codexDialTimeout = 5 * time.Second

// maxCodexGen bounds a generation, so the file name stays short.
const maxCodexGen = 1 << 31

// codexBindingID is validBindingId of src/codex/managed.ts.
var codexBindingID = regexp.MustCompile(`^[0-9a-f][0-9a-f-]{7,63}$`)

// labelGen is how the plugin writes a generation.
var labelGen = regexp.MustCompile(`^[1-9][0-9]*$`)

// CodexDirs are the folders a managed Codex App Server's socket may be in on
// this host: the plugin's preflight takes ${XDG_RUNTIME_DIR:-$HOME/.cache}
// /gjetr/codex in the core's environment, which need not be the relay's, so
// both forms are candidates, and systemd's /run/user/<uid> on Linux. A
// label picks one of these; it can never name another folder.
func CodexDirs(home string, getenv func(string) string) []string {
	var dirs []string
	add := func(base string) {
		if !filepath.IsAbs(base) {
			return
		}
		d := filepath.Join(base, "gjetr", "codex")
		for _, have := range dirs {
			if have == d {
				return
			}
		}
		dirs = append(dirs, d)
	}
	if x := getenv("XDG_RUNTIME_DIR"); x != "" {
		add(x)
	}
	if runtime.GOOS == "linux" {
		add("/run/user/" + strconv.Itoa(os.Getuid()))
	}
	if home != "" {
		add(filepath.Join(home, ".cache"))
	}
	return dirs
}

// codexOn reports whether this relay offers Codex pipes: on a Unix host,
// with somewhere a socket may be, and not turned off.
func (s *Server) codexOn() bool {
	return !s.NoCodex && runtime.GOOS != "windows" && len(s.CodexDirs) > 0
}

// opening is a Codex pipe being checked. cancelled is set, under the
// session's lock, when its number was closed or the session ended first.
type opening struct {
	cancelled bool
	// counted: closed by the phone while its check runs, and counted in
	// stopping until the check returns, so closing and reopening a number
	// cannot pile up checks on the relay's one core connection.
	counted bool
}

// codexRefusal is why a codex.open was refused.
type codexRefusal struct {
	kind string
	why  string
}

func (r *codexRefusal) Error() string { return r.kind + ": " + r.why }

func refuseCodex(kind, why string) *codexRefusal { return &codexRefusal{kind: kind, why: why} }

// openCodex starts checking a codex.open for pipe n. The check runs off
// the reader, which goes on; the pipe is the phone's only once pipe.opened
// is sent, and bytes for it before that are dropped. A non-empty result is
// a protocol error.
func (s *session2) openCodex(n int, binding string, gen int64) string {
	refuse := func(code int, kind, why string) {
		s.urgent(wire.PipeMsg{T: wire.TPipeClosed, Pipe: n, Code: code, Reason: why, Kind: kind})
	}
	if n < 1 || n > s.srv.MaxPipes {
		refuse(wire.CloseTooMany, "", "no such pipe")
		return ""
	}
	s.mu.Lock()
	switch {
	case s.over:
		s.mu.Unlock()
		return ""
	case s.pipes[n] != nil || s.opening[n] != nil:
		s.mu.Unlock()
		return "codex.open on a pipe that is open"
	case len(s.pipes)+len(s.opening)+s.stopping >= 2*s.srv.MaxPipes:
		s.mu.Unlock()
		refuse(wire.CloseTooMany, "", "closed pipes are still stopping")
		return ""
	}
	if !codexBindingID.MatchString(binding) || gen < 1 || gen > maxCodexGen {
		s.mu.Unlock()
		refuse(wire.CloseCodexRefused, wire.CodexBadTarget, "not a managed Codex binding and generation")
		return ""
	}
	o := &opening{}
	s.opening[n] = o
	s.mu.Unlock()
	go func() {
		conn, err := s.srv.dialCodex(binding, gen)
		s.mu.Lock()
		if o.counted {
			s.stopping--
		}
		live := !o.cancelled && !s.over
		if live {
			delete(s.opening, n)
		}
		if err != nil || !live {
			s.mu.Unlock()
			if conn != nil {
				conn.Close()
			}
			if err != nil && live {
				var r *codexRefusal
				if !errors.As(err, &r) {
					r = refuseCodex(wire.CodexUnreachable, err.Error())
				}
				s.log.Info("codex pipe refused", "pipe", n, "binding", binding, "gen", gen, "kind", r.kind, "reason", r.why)
				refuse(wire.CloseCodexRefused, r.kind, r.why)
			}
			return
		}
		p := newPipe(s, n, newCodexEnd(conn))
		s.pipes[n] = p
		s.mu.Unlock()
		s.log.Info("codex pipe open", "pipe", n, "binding", binding, "gen", gen)
		s.urgent(wire.PipeMsg{T: wire.TPipeOpened, Pipe: n})
		p.start()
	}()
	return ""
}

// coreTerminal is what the check reads of a terminal in terminal.list.
type coreTerminal struct {
	Address string         `json:"address"`
	State   string         `json:"state"`
	Labels  map[string]any `json:"labels"`
}

func (t coreTerminal) label(key string) string {
	v, _ := t.Labels[key].(string)
	return v
}

// dialCodex finds the App Server of binding at generation gen on this
// relay's core, checks its socket and dials it.
func (s *Server) dialCodex(binding string, gen int64) (net.Conn, error) {
	path, err := s.codexSocket(binding, gen)
	if err != nil {
		return nil, err
	}
	path, err = checkCodexSocket(path)
	if err != nil {
		return nil, err
	}
	s.Log.Debug("codex socket", "path", path)
	d := net.Dialer{Timeout: codexDialTimeout}
	ctx, cancel := context.WithTimeout(context.Background(), codexDialTimeout)
	defer cancel()
	conn, err := d.DialContext(ctx, "unix", path)
	if err != nil {
		return nil, refuseCodex(wire.CodexUnreachable, "the App Server's socket did not answer")
	}
	// Whatever moved between the checks and the dial, the process that
	// answered must be this user's: no link swapped in a shared folder can
	// hand a phone's App Server traffic to another user (review of 5281987).
	if uid, err := codexPeerUID(conn); err != nil || uid != os.Getuid() {
		conn.Close() //nolint:errcheck
		return nil, refuseCodex(wire.CodexNotManaged, "the App Server's socket is not answered by this user")
	}
	return conn, nil
}

// codexSocket is the socket path of binding's App Server at generation gen,
// as the managed rules build it, once the core says that App Server is live
// here and labelled with that very path.
func (s *Server) codexSocket(binding string, gen int64) (string, error) {
	res, cerr := s.core.Call("terminal.list", json.RawMessage(`{"all":true}`))
	if cerr != nil {
		return "", refuseCodex(wire.CodexUnavailable, "the relay could not list the core's terminals")
	}
	var list struct {
		Terminals []coreTerminal `json:"terminals"`
	}
	if json.Unmarshal(res, &list) != nil {
		return "", refuseCodex(wire.CodexUnavailable, "the core's terminal list could not be read")
	}
	want := strconv.FormatInt(gen, 10)
	var servers []coreTerminal
	remote := false
	newest := int64(0)
	for _, t := range list.Terminals {
		if t.label(labelCodex) != binding || t.label(labelCodexRole) != "server" {
			continue
		}
		if strings.Contains(t.Address, "/") {
			remote = true // federated: another machine's, whose socket is not here
			continue
		}
		servers = append(servers, t)
		if g := t.label(labelCodexGen); labelGen.MatchString(g) {
			if v, err := strconv.ParseInt(g, 10, 64); err == nil && v > newest {
				newest = v
			}
		}
	}
	if len(servers) == 0 {
		if remote {
			return "", refuseCodex(wire.CodexRemote, "this agent's App Server is on another machine")
		}
		return "", refuseCodex(wire.CodexNotFound, "no App Server of this agent on this core")
	}
	if newest != gen {
		return "", refuseCodex(wire.CodexStale, "this agent's App Server is of generation "+strconv.FormatInt(newest, 10))
	}
	var at []coreTerminal
	for _, t := range servers {
		if t.label(labelCodexGen) == want {
			at = append(at, t)
		}
	}
	if len(at) != 1 {
		return "", refuseCodex(wire.CodexNotManaged, "more than one App Server claims this agent")
	}
	server := at[0]
	if server.State != "live" {
		return "", refuseCodex(wire.CodexStale, "this agent's App Server has ended")
	}
	label := server.label(labelCodexSock)
	if !filepath.IsAbs(label) {
		return "", refuseCodex(wire.CodexNotManaged, "the App Server's socket is not where managed Codex puts it")
	}
	// The plugin joins the folder its preflight printed, which may carry a doubled slash.
	label = filepath.Clean(label)
	name := binding + "." + want + ".sock"
	for _, dir := range s.CodexDirs {
		if path := filepath.Join(dir, name); label == path {
			return path, nil
		}
	}
	return "", refuseCodex(wire.CodexNotManaged, "the App Server's socket is not where managed Codex puts it")
}

// codexEnd is an App Server's socket as a pipe's end.
type codexEnd struct {
	conn     net.Conn
	gone     chan struct{} // closed when a read fails: the App Server closed, or stop did
	goneOnce sync.Once
}

func newCodexEnd(conn net.Conn) *codexEnd {
	return &codexEnd{conn: conn, gone: make(chan struct{})}
}

func (e *codexEnd) Write(b []byte) (int, error) { return e.conn.Write(b) }

func (e *codexEnd) Read(b []byte) (int, error) {
	n, err := e.conn.Read(b)
	if err != nil {
		e.goneOnce.Do(func() { close(e.gone) })
	}
	return n, err
}

func (e *codexEnd) exited() <-chan struct{} { return e.gone }
func (e *codexEnd) cut()                    { e.conn.Close() }
func (e *codexEnd) stop()                   { e.conn.Close() }
func (e *codexEnd) code() (int, string)     { return wire.CloseCodexEnded, "the App Server" }
func (e *codexEnd) exitWhy() string         { return "the App Server closed the connection" }
func (e *codexEnd) desc() string            { return "socket closed" }
