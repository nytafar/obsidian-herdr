// Package relay is the daemon: the WebSocket listener on loopback, the
// handshake gate, one `hc connect` per session, the limits, and the control
// socket the CLI talks to.
package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/handshake"
	"github.com/nytafar/obsidian-herdr/relay/internal/invites"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// Server is the daemon. Fill the exported fields, then call Serve.
type Server struct {
	Static      noise.DHKey
	Devices     *devices.Store
	Invites     *invites.Book
	Version     string
	Port        int // reported by status
	MaxSessions int
	MaxPerDev   int
	Log         *slog.Logger
	// FindHC is called per session, so hc installed later is found.
	FindHC func() (string, error)
	// Shutdown, when set, stops the daemon as SIGTERM does; the control
	// socket's stop calls it (Windows has no SIGTERM to send).
	Shutdown func()

	HandshakeTimeout time.Duration // 10 s
	TermAfter        time.Duration // 2 s after the socket closes
	KillAfter        time.Duration // 5 s after the socket closes
	RevokeScan       time.Duration // how often devices.json is checked for revokes made without the daemon
	Now              func() time.Time

	initOnce sync.Once
	gate     *gate

	mu       sync.Mutex
	sessions map[*session]struct{}
	closing  bool
	handlers sync.WaitGroup
}

func (s *Server) init() {
	s.initOnce.Do(func() {
		if s.HandshakeTimeout == 0 {
			s.HandshakeTimeout = 10 * time.Second
		}
		if s.TermAfter == 0 {
			s.TermAfter = 2 * time.Second
		}
		if s.KillAfter == 0 {
			s.KillAfter = 5 * time.Second
		}
		if s.RevokeScan == 0 {
			s.RevokeScan = 2 * time.Second
		}
		if s.MaxSessions == 0 {
			s.MaxSessions = 8
		}
		if s.MaxPerDev == 0 {
			s.MaxPerDev = 4
		}
		if s.Now == nil {
			s.Now = time.Now
		}
		if s.Log == nil {
			s.Log = slog.Default()
		}
		s.gate = newGate(s.Now)
		s.sessions = map[*session]struct{}{}
	})
}

// Handler returns the HTTP handler: the WebSocket on / and GET /status.
func (s *Server) Handler() http.Handler {
	s.init()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", s.handleStatus)
	mux.HandleFunc("/{$}", s.handleWS)
	mux.HandleFunc("/", http.NotFound)
	return mux
}

// StatusBody is GET /status. It names no device and no host: anyone on the
// tailnet can read it.
type StatusBody struct {
	Relay     string `json:"relay"`
	Version   string `json:"version"`
	Protocols []int  `json:"protocols"`
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(StatusBody{Relay: "gjetr-relay", Version: s.Version, Protocols: []int{wire.ProtocolVersion}}) //nolint:errcheck
}

// offers reports whether the request offers the relay's subprotocol.
func offers(r *http.Request) bool {
	for _, v := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, p := range strings.Split(v, ",") {
			if strings.TrimSpace(p) == wire.Subprotocol {
				return true
			}
		}
	}
	return false
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "WebSocket only", http.StatusUpgradeRequired)
		return
	}
	// A mismatch fails the upgrade, so the phone can tell an old or new relay
	// from the missing protocol rather than guess from a close.
	if !offers(r) {
		http.Error(w, "unsupported subprotocol: this relay speaks "+wire.Subprotocol, http.StatusBadRequest)
		return
	}
	src := source(r)
	if !s.gate.acquire(src) {
		http.Error(w, "busy", http.StatusServiceUnavailable)
		return
	}
	released := false
	release := func() {
		if !released {
			released = true
			s.gate.release(src)
		}
	}
	defer release()

	if !s.gate.wait(r.Context(), src) || !s.enter() {
		http.Error(w, "busy", http.StatusServiceUnavailable)
		return
	}
	defer s.handlers.Done()

	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols: []string{wire.Subprotocol},
		// The Noise handshake is the gate; Origin proves nothing here, and
		// Obsidian's mobile WebView sends its own.
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	ws.SetReadLimit(2 * wire.MaxMessage) // longer than a Noise message is 4400, far longer 1009
	conn := wsconn.New(context.Background(), ws)
	log := s.Log.With("remote", src)
	if login := r.Header.Get("Tailscale-User-Login"); login != "" {
		log = log.With("tailscale_login", fmt.Sprintf("%q", login))
	}
	log.Info("connect")

	res, first, ok := s.handshake(conn, src, log)
	release()
	if !ok {
		return
	}
	if res.Mode == wire.ModePair {
		log.Info("paired", "device", res.Device.ID)
		ws.Close(wire.CloseNormal, "paired") //nolint:errcheck
		return
	}
	s.runSession(conn, res, first, log.With("device", res.Device.ID))
}

// handshake runs the gate under the handshake timeout. For a session the
// gate ends only with the phone's first transport message, so a replayed
// message 1 (which IK cannot tell from a fresh one) never starts hc: the
// replayer has no keys to write a transport message with. hc's protocol has
// the client speak first (hello), so a real phone always sends one at once.
// It returns false when the connection is already being closed.
func (s *Server) handshake(conn *wsconn.Conn, src string, log *slog.Logger) (*handshake.Result, []byte, bool) {
	fired := make(chan struct{})
	timer := time.AfterFunc(s.HandshakeTimeout, func() {
		defer close(fired)
		conn.WS.Close(wire.CloseProtocol, "handshake timeout") //nolint:errcheck
	})
	responder := &handshake.Responder{Static: s.Static, Devices: s.Devices, Invites: s.Invites, Version: s.Version}
	res, err := responder.Run(conn)
	var first []byte
	if err == nil && res.Mode == wire.ModeSession {
		first, err = readTransport(conn, res.Recv)
	}
	if !timer.Stop() {
		<-fired
		s.gate.fail(src)
		log.Info("handshake refused", "code", wire.CloseProtocol, "reason", "handshake timeout")
		return nil, nil, false
	}
	var ref *handshake.Refusal
	switch {
	case errors.As(err, &ref):
		if ref.Code != wire.CloseInternal {
			s.gate.fail(src)
		}
		log.Info("handshake refused", "code", ref.Code, "reason", ref.Reason)
		conn.WS.Close(websocket.StatusCode(ref.Code), ref.Reason) //nolint:errcheck
		return nil, nil, false
	case err != nil:
		s.gate.fail(src)
		log.Info("handshake abandoned by peer")
		conn.WS.CloseNow() //nolint:errcheck
		return nil, nil, false
	}
	log.Info("handshake ok", "mode", res.Mode, "device", res.Device.ID)
	return res, first, true
}

// runSession starts hc for an authenticated session, hands it the first
// message, and moves bytes until either side ends.
func (s *Server) runSession(conn *wsconn.Conn, res *handshake.Result, first []byte, log *slog.Logger) {
	sess := newSession(s, res.Device.ID, conn)
	sess.recv, sess.send = res.Recv, res.Send
	if code, why := s.reserve(sess); code != 0 {
		log.Info("session refused", "code", code, "reason", why)
		conn.WS.Close(websocket.StatusCode(code), why) //nolint:errcheck
		return
	}
	defer s.unregister(sess)
	// Check again now the session is registered: a revoke that landed after
	// the handshake read the list either sees this session in EndDevice or
	// has already written the file this reads.
	if dev, err := s.Devices.Get(res.Device.ID); err != nil || dev.Revoked() || dev.PublicKey != res.Device.PublicKey {
		log.Info("session refused", "code", wire.CloseRevoked, "reason", "revoked during handshake")
		conn.WS.Close(wire.CloseRevoked, "device revoked") //nolint:errcheck
		return
	}
	if err := s.Devices.Touch(res.Device.ID); err != nil {
		log.Warn("could not record last seen", "err", err)
	}
	hcPath, err := s.FindHC()
	if err == nil {
		err = sess.start(hcPath)
	}
	if err != nil {
		log.Warn("hc not started", "err", err)
		conn.WS.Close(wire.CloseHcMissing, "hc not found or failed to start") //nolint:errcheck
		return
	}
	log.Info("session start", "pid", sess.cmd.Process.Pid)
	sess.run(first)
	log.Info("session end", "code", sess.endCode, "reason", sess.endWhy, "hc", sess.exitDesc)
}

// reserve registers a session within the limits; a non-zero code refuses it.
func (s *Server) reserve(sess *session) (int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return wire.CloseShutdown, "relay shutting down"
	}
	if len(s.sessions) >= s.MaxSessions {
		return wire.CloseTooMany, "too many sessions"
	}
	n := 0
	for o := range s.sessions {
		if o.device == sess.device {
			n++
		}
	}
	if n >= s.MaxPerDev {
		return wire.CloseTooMany, "too many sessions for this device"
	}
	s.sessions[sess] = struct{}{}
	return 0, ""
}

func (s *Server) unregister(sess *session) {
	s.mu.Lock()
	delete(s.sessions, sess)
	s.mu.Unlock()
}

// enter counts a WebSocket handler unless the server is shutting down; the
// check and the count happen under one lock so Serve's final Wait sees it.
func (s *Server) enter() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return false
	}
	s.handlers.Add(1)
	return true
}

// SessionCounts returns live sessions per device id, and the total.
func (s *Server) SessionCounts() (map[string]int, int) {
	s.init()
	s.mu.Lock()
	defer s.mu.Unlock()
	m := map[string]int{}
	for o := range s.sessions {
		m[o.device]++
	}
	return m, len(s.sessions)
}

// EndDevice ends every live session of one device with code, at once, and
// returns how many it ended.
func (s *Server) EndDevice(id string, code int, why string) int {
	s.init()
	s.mu.Lock()
	var hit []*session
	for o := range s.sessions {
		if o.device == id {
			hit = append(hit, o)
		}
	}
	s.mu.Unlock()
	for _, o := range hit {
		o.end(code, why, true)
	}
	return len(hit)
}

// scanRevoked ends sessions whose device was revoked or removed in
// devices.json by something other than this daemon (the CLI falls back to
// editing the file when it cannot reach the control socket).
func (s *Server) scanRevoked() {
	list, err := s.Devices.List()
	if err != nil {
		s.Log.Warn("device list unreadable", "err", err)
		return
	}
	state := map[string]devices.Device{}
	for _, d := range list {
		state[d.ID] = d
	}
	counts, _ := s.SessionCounts()
	for id := range counts {
		d, ok := state[id]
		switch {
		case !ok:
			n := s.EndDevice(id, wire.CloseUnknownDevice, "device removed")
			s.Log.Info("device removed", "device", id, "sessions_ended", n)
		case d.Revoked():
			n := s.EndDevice(id, wire.CloseRevoked, "device revoked")
			s.Log.Info("revoke", "device", id, "sessions_ended", n)
		}
	}
}

// Serve accepts on ln until ctx ends, then closes every session with 4020,
// waits for every hc to exit, and returns.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	s.init()
	hs := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- hs.Serve(ln) }()

	tick := time.NewTicker(s.RevokeScan)
	defer tick.Stop()
	for running := true; running; {
		select {
		case <-ctx.Done():
			running = false
		case err := <-errc:
			return err
		case <-tick.C:
			s.scanRevoked()
		}
	}

	s.mu.Lock()
	s.closing = true
	all := make([]*session, 0, len(s.sessions))
	for o := range s.sessions {
		all = append(all, o)
	}
	s.mu.Unlock()
	for _, o := range all {
		o.end(wire.CloseShutdown, "relay shutting down", true)
	}
	sctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	hs.Shutdown(sctx) //nolint:errcheck // hijacked WebSockets are not waited for here
	s.handlers.Wait()
	return nil
}
