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

	"github.com/nytafar/obsidian-herdr/relay/internal/corecall"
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

	// Protocol 2 (the relay v2 spec).
	// Tails reads transcripts for the phone; nil turns the tail capability
	// off, and the phone reads through hc as under protocol 1.
	Tails Tails
	// NoCompression and NoEarly turn off deflated bodies and the early
	// block of message 1 (config: compression = false, early = false).
	NoCompression bool
	NoEarly       bool
	// CodexDirs are the folders a managed Codex App Server's socket may be
	// in (CodexDirs); empty, or NoCodex (config: codex = false), turns the
	// codex capability off.
	CodexDirs []string
	NoCodex   bool
	MaxPipes  int           // per socket; 4
	PipeStall time.Duration // how long an hc that stopped reading may hold a socket's reader; 2 s
	// PingEvery and PingWait: every socket of either protocol is pinged,
	// and dropped when no pong comes in time. 20 s and 10 s.
	PingEvery time.Duration
	PingWait  time.Duration
	// PingRate is the slowest link a ping's answer is waited for on, in
	// bytes a second: 16 KiB (keepAlive).
	PingRate int
	// StartCore replaces the relay's own plain-mode `hc connect` (tests).
	StartCore func() (*corecall.Proc, error)
	// coreTimeout bounds one core call, its wait for its turn included;
	// zero is the Caller's 5 s. Tests that queue slow calls raise it.
	coreTimeout time.Duration

	initOnce sync.Once
	gate     *gate
	core     *corecall.Caller

	mu        sync.Mutex
	sessions  map[*session]struct{}
	sessions2 map[string]*session2 // protocol 2: one socket per device id
	// handshaking2: protocol 2 sessions from message 2 to their first
	// transport message, when they join sessions2. Only EndDevice reads it.
	handshaking2 map[*session2]struct{}
	closing      bool
	handlers     sync.WaitGroup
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
		if s.MaxPipes == 0 {
			s.MaxPipes = 4
		}
		if s.MaxPipes > wire.MaxPipeNumber {
			s.MaxPipes = wire.MaxPipeNumber
		}
		if s.PipeStall == 0 {
			s.PipeStall = 2 * time.Second
		}
		if s.PingEvery == 0 {
			s.PingEvery = 20 * time.Second
		}
		if s.PingWait == 0 {
			s.PingWait = 10 * time.Second
		}
		if s.PingRate <= 0 {
			s.PingRate = 16 * 1024
		}
		start := s.StartCore
		if start == nil {
			start = s.startCore
		}
		s.core = &corecall.Caller{Start: start, Timeout: s.coreTimeout}
		s.gate = newGate(s.Now)
		s.sessions = map[*session]struct{}{}
		s.sessions2 = map[string]*session2{}
		s.handshaking2 = map[*session2]struct{}{}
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
	json.NewEncoder(w).Encode(StatusBody{Relay: "gjetr-relay", Version: s.Version, Protocols: wire.Protocols}) //nolint:errcheck
}

// offered returns the protocol to speak on a socket: 2 when the request
// offers it, else 1 when it offers that, else 0. A phone that knows both
// offers both, and an old phone gets protocol 1 exactly as it was.
func offered(r *http.Request) int {
	proto := 0
	for _, v := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, p := range strings.Split(v, ",") {
			switch strings.TrimSpace(p) {
			case wire.Subprotocol2:
				return 2
			case wire.Subprotocol:
				proto = 1
			}
		}
	}
	return proto
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "WebSocket only", http.StatusUpgradeRequired)
		return
	}
	// A mismatch fails the upgrade, so the phone can tell an old or new relay
	// from the missing protocol rather than guess from a close.
	proto := offered(r)
	if proto == 0 {
		http.Error(w, "unsupported subprotocol: this relay speaks "+wire.Subprotocol2+" and "+wire.Subprotocol, http.StatusBadRequest)
		return
	}
	subprotocol := wire.Subprotocol
	if proto == 2 {
		subprotocol = wire.Subprotocol2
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
		Subprotocols: []string{subprotocol},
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

	res, first, sess2, ok := s.handshake(conn, src, log, proto)
	release()
	if !ok {
		return
	}
	if res.Mode == wire.ModePair {
		log.Info("paired", "device", res.Device.ID)
		ws.Close(wire.CloseNormal, "paired") //nolint:errcheck
		return
	}
	if sess2 != nil {
		s.runSession2(conn, sess2, res, first)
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
//
// Under protocol 2 the session exists from message 2 on, because the
// answers to message 1's early block go out right behind it. Those are
// reads, sealed under keys a replayer does not have, and run once per ts
// (hello2). The socket still counts as a session, replaces the device's
// older one and may start hc only with the first transport message. The
// session is returned for a protocol 2 session, and is already cleaned up
// when the handshake fails.
func (s *Server) handshake(conn *wsconn.Conn, src string, log *slog.Logger, proto int) (*handshake.Result, []byte, *session2, bool) {
	fired := make(chan struct{})
	timer := time.AfterFunc(s.HandshakeTimeout, func() {
		defer close(fired)
		conn.WS.Close(wire.CloseProtocol, "handshake timeout") //nolint:errcheck
	})
	responder := &handshake.Responder{Static: s.Static, Devices: s.Devices, Invites: s.Invites, Version: s.Version, Proto: proto, Session2: s.hello2}
	res, err := responder.Run(conn)
	var first []byte
	var sess2 *session2
	if err == nil && res.Mode == wire.ModeSession {
		if proto == 2 {
			sess2 = s.begin2(conn, res, log.With("device", res.Device.ID, "protocol", 2))
		}
		first, err = readTransport(conn, res.Recv)
	}
	// abandon ends a protocol 2 session begun at message 2. The socket is
	// closed before the session's writer is waited for: early answers may
	// sit in a write to a peer that stopped reading, and only a closed
	// socket ends that write (a refused first message would otherwise hold
	// the handler, its gate slot and shutdown for as long as the peer likes).
	abandon := func(closeLink func()) {
		if sess2 != nil {
			s.unpend2(sess2)
			sess2.end(wire.CloseProtocol, "handshake failed", endLeave)
		}
		closeLink()
		if sess2 != nil {
			sess2.finish()
		}
	}
	if !timer.Stop() {
		<-fired
		abandon(func() {}) // the timer closed the socket
		s.gate.fail(src)
		log.Info("handshake refused", "code", wire.CloseProtocol, "reason", "handshake timeout")
		return nil, nil, nil, false
	}
	var ref *handshake.Refusal
	switch {
	case errors.As(err, &ref):
		if ref.Code != wire.CloseInternal {
			s.gate.fail(src)
		}
		log.Info("handshake refused", "code", ref.Code, "reason", ref.Reason)
		// Close is bounded (its own write and wait limits) and ends a write stuck
		// behind a peer that stopped reading, so the refusal's code still goes.
		abandon(func() { conn.WS.Close(websocket.StatusCode(ref.Code), ref.Reason) }) //nolint:errcheck
		return nil, nil, nil, false
	case err != nil:
		abandon(func() { conn.WS.CloseNow() }) //nolint:errcheck
		s.gate.fail(src)
		log.Info("handshake abandoned by peer")
		return nil, nil, nil, false
	}
	log.Info("handshake ok", "mode", res.Mode, "device", res.Device.ID)
	return res, first, sess2, true
}

// caps2 is what this relay offers inside protocol 2.
func (s *Server) caps2() []string {
	caps := []string{wire.CapPipes, wire.CapCall}
	if !s.NoEarly {
		caps = append(caps, wire.CapEarly)
	}
	if s.Tails != nil {
		caps = append(caps, wire.CapTail)
	}
	if s.codexOn() {
		caps = append(caps, wire.CapCodex)
	}
	if !s.NoCompression {
		caps = append(caps, wire.CapDeflate)
	}
	return caps
}

// hello2 answers a protocol 2 message 1 from a device that may open a
// session. A message 1 can be replayed, so its early block is run only when
// its ts is greater than every ts accepted from the device before.
func (s *Server) hello2(dev devices.Device, hello wire.Hello2) wire.Reply2 {
	rep := wire.Reply2{
		Caps:   s.caps2(),
		Early:  wire.EarlyOff,
		Limits: wire.Limits{Pipes: s.MaxPipes, Tails: maxTails, Chunk: tailChunk},
	}
	if s.NoEarly || hello.Early == nil {
		return rep
	}
	if ok, high := s.Devices.AcceptTS(dev, hello.TS); ok {
		rep.Early = wire.EarlyOK
	} else {
		rep.Early, rep.TS = wire.EarlyStale, high
	}
	return rep
}

// begin2 makes the protocol 2 session behind message 2 and starts what
// message 1 asked for early.
func (s *Server) begin2(conn *wsconn.Conn, res *handshake.Result, log *slog.Logger) *session2 {
	compress := false
	if !s.NoCompression {
		for _, c := range res.Hello.Caps {
			if c == wire.CapDeflate {
				compress = true
			}
		}
	}
	sess := newSession2(s, res.Device.ID, &noiseLink{conn: conn, recv: res.Recv, send: res.Send}, compress, log)
	// Known to EndDevice from here on, so a revoke ends it before its first
	// transport message too; a revoke that landed before is read here.
	s.mu.Lock()
	s.handshaking2[sess] = struct{}{}
	s.mu.Unlock()
	if dev, err := s.Devices.Get(res.Device.ID); err != nil || dev.Revoked() || dev.PublicKey != res.Device.PublicKey {
		sess.end(wire.CloseRevoked, "device revoked", endClose)
		return sess
	}
	if res.Reply.Early == wire.EarlyOK && res.Hello.Early != nil {
		sess.early(res.Hello.Early)
	}
	return sess
}

// runSession2 registers a protocol 2 session, which replaces the device's
// older socket, and runs it until it ends.
func (s *Server) runSession2(conn *wsconn.Conn, sess *session2, res *handshake.Result, first []byte) {
	log := sess.log
	refuse := func(code int, why string) {
		log.Info("session refused", "code", code, "reason", why)
		sess.end(code, why, endClose)
		sess.finish()
	}
	old, code, why := s.reserve2(sess)
	if code != 0 {
		refuse(code, why)
		return
	}
	defer s.unregister2(sess)
	if old != nil {
		log.Info("replaces the device's older socket")
		old.end(wire.CloseReplaced, "replaced by a newer socket", endClose)
	}
	// As under protocol 1: a revoke that landed after the handshake read
	// the list either sees this session in EndDevice or is read here.
	if dev, err := s.Devices.Get(res.Device.ID); err != nil || dev.Revoked() || dev.PublicKey != res.Device.PublicKey {
		refuse(wire.CloseRevoked, "device revoked")
		return
	}
	s.Devices.Seen(res.Device.ID)
	go s.keepAlive(conn.WS.Ping, sess.ended, conn.Traffic, nil, func() { sess.end(wire.CloseNormal, "no pong", endDrop) })
	log.Info("session start")
	sess.run(first)
	log.Info("session end", "code", sess.endCode, "reason", sess.endWhy)
}

// reserve2 registers a protocol 2 session. It returns the device's older
// protocol 2 session, which the caller ends with 4030: one socket per
// device, so a phone that froze with a socket open can never be locked out
// by it. A non-zero code refuses the new one.
func (s *Server) reserve2(sess *session2) (*session2, int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.handshaking2, sess) // registered below, or refused
	if s.closing {
		return nil, wire.CloseShutdown, "relay shutting down"
	}
	old := s.sessions2[sess.device]
	n := len(s.sessions) + len(s.sessions2)
	if old != nil {
		n--
	}
	if n >= s.MaxSessions {
		return nil, wire.CloseTooMany, "too many sessions"
	}
	s.sessions2[sess.device] = sess
	return old, 0, ""
}

func (s *Server) unregister2(sess *session2) {
	s.mu.Lock()
	if s.sessions2[sess.device] == sess {
		delete(s.sessions2, sess.device)
	}
	s.mu.Unlock()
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
	if len(s.sessions)+len(s.sessions2) >= s.MaxSessions {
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
	for id := range s.sessions2 {
		m[id]++
	}
	return m, len(s.sessions) + len(s.sessions2)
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
	var hit2 []*session2
	if o := s.sessions2[id]; o != nil {
		hit2 = append(hit2, o)
	}
	// Sockets past message 2 that have not sent their first message: early
	// answers may be going out on them.
	for o := range s.handshaking2 {
		if o.device == id {
			hit2 = append(hit2, o)
		}
	}
	s.mu.Unlock()
	for _, o := range hit {
		o.end(code, why, true)
	}
	for _, o := range hit2 {
		o.end(code, why, endClose)
	}
	return len(hit) + len(hit2)
}

// unpend2 forgets a protocol 2 session that was waiting for its first
// transport message.
func (s *Server) unpend2(sess *session2) {
	s.mu.Lock()
	delete(s.handshaking2, sess)
	s.mu.Unlock()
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
	all2 := make([]*session2, 0, len(s.sessions2))
	for _, o := range s.sessions2 {
		all2 = append(all2, o)
	}
	s.mu.Unlock()
	for _, o := range all {
		o.end(wire.CloseShutdown, "relay shutting down", true)
	}
	for _, o := range all2 {
		o.end(wire.CloseShutdown, "relay shutting down", endClose)
	}
	sctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	hs.Shutdown(sctx) //nolint:errcheck // hijacked WebSockets are not waited for here
	s.handlers.Wait()
	s.core.Close()
	if err := s.Devices.Flush(); err != nil {
		s.Log.Warn("could not record last seen", "err", err)
	}
	return nil
}
