package relay

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/handshake"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// What one protocol 2 socket may hold (spec sections 4.1, 4.4 and 4.7).
const (
	maxTails      = 8
	tailChunk     = 32 * 1024
	maxEarlyTails = 3
	maxEarlyCalls = 8
	earlyBudget   = 512 * 1024 // of early tail windows, together
	defaultWindow = 256 * 1024
	maxRequests   = 16 // calls and bulk reads in flight
	maxIDLen      = 64
	drainWait     = time.Second // for a closed pipe's last input to reach hc
)

// noiseLink is a Link over a WebSocket with Noise transport keys.
type noiseLink struct {
	conn *wsconn.Conn
	recv *noise.CipherState
	send *noise.CipherState
}

func (l *noiseLink) Recv() ([]byte, error) { return readTransport(l.conn, l.recv) }

func (l *noiseLink) Send(pt []byte) error {
	ct, err := l.send.Encrypt(nil, nil, pt)
	if err != nil {
		return err
	}
	return l.conn.WriteMessage(ct)
}

func (l *noiseLink) Close(code int, reason string) {
	l.conn.WS.Close(websocket.StatusCode(code), reason) //nolint:errcheck
}

func (l *noiseLink) Drop() { l.conn.WS.CloseNow() } //nolint:errcheck

// session2 is one protocol 2 socket: a control channel, up to MaxPipes hc
// pipes, and the tails and reads the relay serves itself. It keeps nothing
// about what the phone has seen; the phone's cursors say that.
//
// One goroutine reads the link and one writes it (writer). Everything that
// has bytes for the phone hands them to the writer a message at a time and
// waits until they are out, so nothing queues in the relay.
type session2 struct {
	srv      *Server
	device   string
	link     Link
	log      *slog.Logger
	compress bool

	w       *writer
	ended   chan struct{}
	endOnce sync.Once
	endCode int
	endWhy  string
	closing sync.WaitGroup // the link being closed
	work    sync.WaitGroup // the writer and the pipes
	reading chan struct{}  // closed when the reader has returned; nil before run

	mu       sync.Mutex
	over     bool // being torn down: nothing new starts
	pipes    map[int]*pipe
	opening  map[int]*opening // Codex pipes being checked (codex.go)
	stopping int              // closed pipes whose end has not gone yet
	tails    map[string]*tail2
	requests int
	// tailsRunning counts tail goroutines, those of closed tails too.
	tailsRunning int
}

// newSession2 starts the session's writer. Nothing is read yet: early
// answers may go out before the phone's first transport message.
func newSession2(srv *Server, device string, link Link, compress bool, log *slog.Logger) *session2 {
	s := &session2{
		srv: srv, device: device, link: link, log: log, compress: compress,
		ended:   make(chan struct{}),
		pipes:   map[int]*pipe{},
		opening: map[int]*opening{},
		tails:   map[string]*tail2{},
	}
	s.w = newWriter(link, s.ended, func() { s.end(wire.CloseNormal, "peer gone", endDrop) })
	s.work.Add(1)
	go func() {
		defer s.work.Done()
		s.w.run()
	}()
	return s
}

// How end treats the link.
const (
	endClose = iota // send the close code
	endDrop         // the peer is gone: no close frame
	endLeave        // the caller closes the socket itself
)

// end ends the session once. finish, or run, cleans up after it.
func (s *session2) end(code int, why string, how int) {
	s.endOnce.Do(func() {
		s.endCode, s.endWhy = code, why
		if how != endLeave {
			s.closing.Add(1)
			go func() {
				defer s.closing.Done()
				if how == endClose {
					s.link.Close(code, why)
				} else {
					s.link.Drop()
				}
			}()
		}
		close(s.ended)
	})
}

// run reads the link, starting with the phone's first message, until the
// session ends, then cleans up.
func (s *session2) run(first []byte) {
	s.reading = make(chan struct{})
	go s.read(first)
	<-s.ended
	s.finish()
}

// finish stops every pipe and tail and waits for the pipes. The session
// must have ended.
func (s *session2) finish() {
	s.mu.Lock()
	s.over = true
	pipes := make([]*pipe, 0, len(s.pipes))
	for _, p := range s.pipes {
		pipes = append(pipes, p)
	}
	tails := make([]*tail2, 0, len(s.tails))
	for _, t := range s.tails {
		tails = append(tails, t)
	}
	s.tails = map[string]*tail2{}
	for n, o := range s.opening {
		o.cancelled = true
		delete(s.opening, n)
	}
	s.mu.Unlock()
	for _, p := range pipes {
		s.closePipe(p, 0, "", false)
	}
	for _, t := range tails {
		t.close()
	}
	s.work.Wait()
	s.closing.Wait()
	if s.reading != nil {
		<-s.reading
	}
}

func (s *session2) read(pt []byte) {
	defer close(s.reading)
	for {
		if why := s.handle(pt); why != "" {
			s.end(wire.CloseProtocol, why, endClose)
			return
		}
		var err error
		pt, err = s.link.Recv()
		var ref *handshake.Refusal
		if errors.As(err, &ref) {
			s.end(ref.Code, ref.Reason, endClose)
			return
		}
		if err != nil {
			s.end(wire.CloseNormal, "peer closed", endDrop)
			return
		}
	}
}

// handle acts on one message from the phone. A non-empty result is a
// protocol error and ends the socket with 4400; it never holds anything the
// phone sent.
func (s *session2) handle(pt []byte) string {
	if n, ok := wire.PipeOf(pt[0]); ok {
		if len(pt) > 1 {
			s.toPipe(n, pt[1:])
		}
		return ""
	}
	if pt[0] != wire.TypeControl {
		return "unknown message type"
	}
	flags, hb, body, err := wire.ParseControl(pt)
	if err != nil {
		return "malformed control message"
	}
	var h wire.Header
	if json.Unmarshal(hb, &h) != nil || h.T == "" {
		return "malformed control header"
	}
	if !validID(h.ID, false) || !validID(h.RID, false) || !validID(h.N, true) {
		return "malformed id"
	}
	if flags != 0 || len(body) != 0 {
		// The phone sends no bodies in this version.
		s.unsupported(h)
		return ""
	}
	need := func(raw json.RawMessage) bool { return len(raw) > 0 }
	switch h.T {
	case wire.TPing:
		s.urgent(wire.PongMsg{T: wire.TPong, N: h.N})
	case wire.TPipeOpen:
		return s.openPipe(h.Pipe)
	case wire.TCodexOpen:
		if !s.srv.codexOn() {
			s.unsupported(h)
			return ""
		}
		return s.openCodex(h.Pipe, h.Binding, h.Gen)
	case wire.TPipeClose:
		s.mu.Lock()
		p := s.pipes[h.Pipe]
		if o := s.opening[h.Pipe]; o != nil {
			// A Codex pipe still being checked: whatever the check finds is dropped.
			delete(s.opening, h.Pipe)
			o.cancelled = true
			o.counted = true
			s.stopping++
		}
		s.mu.Unlock()
		if p == nil {
			s.urgent(wire.PipeMsg{T: wire.TPipeClosed, Pipe: h.Pipe, Code: wire.CloseNormal, Reason: "closed"})
		} else {
			s.closePipe(p, wire.CloseNormal, "closed", true)
		}
	case wire.TCall:
		if !need(h.ID) {
			return "call without an id"
		}
		s.call(wire.Call{ID: h.ID, Method: h.Method, Params: h.Params})
	case wire.TTailOpen, wire.TTailPause, wire.TTailResume, wire.TTailClose, wire.TTailBefore:
		if !need(h.ID) || (h.T == wire.TTailBefore && !need(h.RID)) {
			return "tail message without an id"
		}
		if s.srv.Tails == nil {
			s.unsupported(h)
			return ""
		}
		s.tailMessage(h)
	case wire.TFileRead, wire.TFileList:
		if !need(h.RID) {
			return "request without an id"
		}
		if s.srv.Tails == nil {
			s.unsupported(h)
			return ""
		}
		if h.T == wire.TFileRead {
			s.fileRead(h)
		} else {
			s.fileList(h)
		}
	default:
		s.unsupported(h)
	}
	return ""
}

// validID reports whether raw is absent or a JSON string or number of at
// most maxIDLen bytes (any JSON value when anyValue, as a ping's n).
func validID(raw json.RawMessage, anyValue bool) bool {
	if len(raw) == 0 {
		return true
	}
	if len(raw) > maxIDLen || !json.Valid(raw) {
		return false
	}
	c := raw[0]
	return anyValue || c == '"' || c == '-' || (c >= '0' && c <= '9')
}

func (s *session2) unsupported(h wire.Header) {
	s.urgent(wire.UnsupportedMsg{T: wire.TUnsupported, Of: h.T, ID: h.ID, RID: h.RID})
}

// control builds a control message's transport plaintexts.
func (s *session2) control(header any, body []byte) [][]byte {
	msgs, err := wire.EncodeControl(header, body, s.compress)
	if err != nil {
		s.log.Warn("control message not encoded", "err", err)
		return nil
	}
	return msgs
}

// urgent sends a bodiless control message ahead of everything else.
func (s *session2) urgent(header any) {
	if msgs := s.control(header, nil); len(msgs) == 1 {
		s.w.put(msgs[0])
	}
}

// --- pipes ---

// openPipe starts an `hc connect` for pipe n. A non-empty result is a
// protocol error.
func (s *session2) openPipe(n int) string {
	refuse := func(code int, why string) {
		s.urgent(wire.PipeMsg{T: wire.TPipeClosed, Pipe: n, Code: code, Reason: why})
	}
	if n < 1 || n > s.srv.MaxPipes {
		refuse(wire.CloseTooMany, "no such pipe")
		return ""
	}
	s.mu.Lock()
	switch {
	case s.over:
		s.mu.Unlock()
		return ""
	case s.opening[n] != nil:
		s.mu.Unlock()
		return "pipe.open on a pipe that is opening"
	case s.pipes[n] != nil:
		s.mu.Unlock()
		s.urgent(wire.PipeMsg{T: wire.TPipeOpened, Pipe: n})
		return ""
	case len(s.pipes)+len(s.opening)+s.stopping >= 2*s.srv.MaxPipes:
		s.mu.Unlock()
		refuse(wire.CloseTooMany, "closed pipes are still stopping")
		return ""
	}
	s.mu.Unlock()
	// Started here, in the reader, so the bytes that follow pipe.open in
	// the same flight find the pipe.
	hcPath, err := s.srv.FindHC()
	var child *hcChild
	if err == nil {
		child, err = s.srv.startChild(hcPath, s.device)
	}
	if err != nil {
		s.log.Warn("hc not started", "pipe", n, "err", err)
		refuse(wire.CloseHcMissing, "hc not found or failed to start")
		return ""
	}
	p := newPipe(s, n, hcEnd{child})
	s.mu.Lock()
	if s.over {
		s.mu.Unlock()
		child.stop()
		return ""
	}
	s.pipes[n] = p
	s.mu.Unlock()
	s.log.Info("pipe open", "pipe", n, "pid", child.cmd.Process.Pid)
	// Queued before the pump starts, and in a class above the pipe's data.
	s.urgent(wire.PipeMsg{T: wire.TPipeOpened, Pipe: n})
	p.start()
	return ""
}

// toPipe hands the phone's bytes to pipe n's end. Bytes for a pipe that is
// not open are dropped, a Codex pipe's before its pipe.opened too. An end
// that has stopped reading holds the reader for at most PipeStall; then its
// pipe is closed, so it cannot hold the socket.
func (s *session2) toPipe(n int, data []byte) {
	s.mu.Lock()
	p := s.pipes[n]
	s.mu.Unlock()
	if p == nil {
		return
	}
	select {
	case p.in <- data:
		return
	default:
	}
	t := time.NewTimer(s.srv.PipeStall)
	defer t.Stop()
	select {
	case p.in <- data:
	case <-p.gone:
	case <-s.ended:
	case <-t.C:
		code, name := p.end.code()
		s.closePipe(p, code, name+" stopped reading", true)
	}
}

// closePipe ends a pipe: its number is free at once, what its end still
// had to say is dropped, and the end is stopped behind it. With notify the
// phone is told. Closing a pipe twice does nothing the second time.
func (s *session2) closePipe(p *pipe, code int, why string, notify bool) {
	s.mu.Lock()
	if s.pipes[p.n] != p {
		s.mu.Unlock()
		return
	}
	delete(s.pipes, p.n)
	s.stopping++
	s.mu.Unlock()
	p.shut()
	s.w.cancel(p.slot)
	if notify {
		s.urgent(wire.PipeMsg{T: wire.TPipeClosed, Pipe: p.n, Code: code, Reason: why})
	}
	s.work.Add(1)
	go func() {
		defer s.work.Done()
		select {
		case <-p.inDone:
		case <-time.After(drainWait):
		}
		p.end.stop()
		<-p.pumped
		s.mu.Lock()
		s.stopping--
		s.mu.Unlock()
		s.log.Info("pipe closed", "pipe", p.n, "code", code, "reason", why, "end", p.end.desc())
	}()
}

// --- calls ---

// request counts a call or a bulk read in; false when too many are running.
func (s *session2) request() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.over || s.requests >= maxRequests {
		return false
	}
	s.requests++
	return true
}

func (s *session2) requestDone() {
	s.mu.Lock()
	s.requests--
	s.mu.Unlock()
}

// call runs one read-only core call and sends its answer. The goroutine is
// not waited for at the end: a core that hangs is cut off by its own
// timeout, and its answer then finds the writer closed.
func (s *session2) call(c wire.Call) {
	fail := func(kind string, code int, msg string) {
		s.urgent(wire.ErrorMsg{T: wire.TCallError, ID: c.ID, Kind: kind, Code: code, Message: msg})
	}
	if !s.request() {
		fail(wire.KindLimit, 0, "too many requests at once")
		return
	}
	go func() {
		defer s.requestDone()
		res, cerr := s.srv.core.Call(c.Method, c.Params)
		switch {
		case cerr != nil:
			fail(cerr.Kind, cerr.Code, cerr.Message)
		case len(res) > wire.MaxJoinedBody:
			fail(wire.KindTooLarge, 0, "result too large")
		default:
			s.w.offer(newSlot(classLive), s.control(wire.IDMsg{T: wire.TCallResult, ID: c.ID}, res)...)
		}
	}()
}

// early runs what rode in message 1: reads only, each answered as it would
// be on an open socket.
func (s *session2) early(e *wire.Early) {
	for i, c := range e.Calls {
		if len(c.ID) == 0 || !validID(c.ID, false) {
			continue
		}
		if i >= maxEarlyCalls {
			s.urgent(wire.ErrorMsg{T: wire.TCallError, ID: c.ID, Kind: wire.KindLimit})
			continue
		}
		s.call(c)
	}
	if s.srv.Tails == nil {
		return
	}
	tails := e.Tails
	if len(tails) > maxEarlyTails {
		for _, t := range tails[maxEarlyTails:] {
			if len(t.ID) > 0 && validID(t.ID, false) {
				s.urgent(wire.ErrorMsg{T: wire.TTailError, ID: t.ID, Kind: wire.KindLimit})
			}
		}
		tails = tails[:maxEarlyTails]
	}
	total := 0
	for _, t := range tails {
		if t.Window <= 0 {
			t.Window = defaultWindow
		}
		total += t.Window
	}
	for _, t := range tails {
		if len(t.ID) == 0 || !validID(t.ID, false) {
			continue
		}
		if t.Window <= 0 {
			t.Window = defaultWindow
		}
		if total > earlyBudget {
			t.Window = min(t.Window, earlyBudget/len(tails))
		}
		s.openTail(t)
	}
}

// --- tails ---

// tail2 is one followed file on this socket. Its goroutine makes every
// call into the library that can touch a file (Open, Next, Pause, Resume,
// Close), so a read that hangs holds that tail and nothing else: never the
// socket's reader, its keys or its pings.
type tail2 struct {
	s    *session2
	id   json.RawMessage
	slot *slot
	done chan struct{} // closed by close: the phone, the session's end, or an error
	once sync.Once

	paused atomic.Bool   // what the phone last asked for
	poke   chan struct{} // paused changed

	opened chan struct{} // closed when Open has returned
	t      Tail          // set before opened closes; nil when Open failed
}

// close ends the tail for the session: nothing more of it is sent. Its
// goroutine closes the library's side when it next comes round.
func (t *tail2) close() {
	t.once.Do(func() {
		close(t.done)
		t.s.w.cancel(t.slot)
	})
}

func (s *session2) tailError(id json.RawMessage, kind string) {
	s.urgent(wire.ErrorMsg{T: wire.TTailError, ID: id, Kind: kind})
}

// kind names a library error for the wire, as the library names it and
// nothing more; a closed library is an I/O error to the phone.
func (s *session2) kind(err error) string {
	k := s.srv.Tails.Kind(err)
	if k == "closed" || k == "" {
		return wire.KindIO
	}
	return k
}

// openTail registers a tail and starts its goroutine. The limits are the
// session's own, whatever the library allows: maxTails open at once, and
// no more than twice that still on their way out.
func (s *session2) openTail(o wire.TailOpen) {
	key := string(o.ID)
	t := &tail2{s: s, id: o.ID, slot: newSlot(classLive), done: make(chan struct{}),
		poke: make(chan struct{}, 1), opened: make(chan struct{})}
	s.mu.Lock()
	old := s.tails[key]
	delete(s.tails, key)
	full := len(s.tails) >= maxTails || s.tailsRunning >= 2*maxTails
	over := s.over
	if !full && !over {
		s.tails[key] = t
		s.tailsRunning++
	}
	s.mu.Unlock()
	if old != nil {
		old.close()
	}
	if over {
		return
	}
	if full {
		s.tailError(o.ID, wire.KindLimit)
		return
	}
	opts := TailOptions{Path: o.Path, Window: int64(o.Window), Partial: o.Partial}
	if o.Epoch != nil && o.Offset != nil {
		opts.HasCursor, opts.Epoch, opts.Offset = true, *o.Epoch, *o.Offset
	}
	go t.follow(opts)
}

// fail ends the tail with an error, unless it was closed first.
func (t *tail2) fail(err error) {
	s := t.s
	select {
	case <-t.done: // closed under the read: the phone is not waiting for it
		return
	default:
	}
	s.mu.Lock()
	if s.tails[string(t.id)] == t {
		delete(s.tails, string(t.id))
	}
	s.mu.Unlock()
	t.close()
	s.tailError(t.id, s.kind(err))
}

// follow opens the file and sends what the tail has, a chunk at a time,
// each read only when the one before it is out: the library keeps one
// offset, and a slow phone slows the reading. It is not waited for when
// the session ends, so a library call that hangs cannot hold the socket's
// teardown; it finds the tail closed when it returns.
func (t *tail2) follow(opts TailOptions) {
	s := t.s
	defer func() {
		s.mu.Lock()
		s.tailsRunning--
		s.mu.Unlock()
	}()
	lt, err := s.srv.Tails.Open(opts)
	if err != nil {
		close(t.opened)
		t.fail(err)
		return
	}
	t.t = lt
	close(t.opened)
	defer lt.Close() //nolint:errcheck
	s.log.Debug("tail open", "path", opts.Path)
	buf := make([]byte, tailChunk)
	paused, answered := false, false
	for {
		select {
		case <-lt.Ready():
		case <-t.poke:
		case <-t.done:
			return
		case <-s.ended:
			return
		}
		// A pause that arrives before the open's answer waits for it:
		// every tail.open is answered.
		if want := t.paused.Load(); answered && want != paused {
			paused = want
			if want {
				lt.Pause()
			} else {
				lt.Resume()
			}
		}
		for {
			// What the phone asked for holds from its message on, whether
			// or not the library has heard yet.
			if answered && t.paused.Load() {
				break
			}
			c, ok, err := lt.Next(buf)
			if err != nil {
				t.fail(err)
				return
			}
			if !ok {
				break
			}
			h := wire.DataMsg{T: wire.TTailData, ID: t.id, Epoch: &c.Epoch, Start: c.Start, End: c.End, Line: &c.Line,
				Restart: c.Restart, Cont: c.Cont, EOF: c.EOF, Partial: c.Partial}
			if !s.w.offer(t.slot, s.control(h, c.Data)...) {
				return
			}
			if !answered {
				answered = true
				kick(t.poke)
			}
		}
	}
}

func (s *session2) tailMessage(h wire.Header) {
	if h.T == wire.TTailOpen {
		s.openTail(wire.TailOpen{ID: h.ID, Path: h.Path, Epoch: h.Epoch, Offset: h.Offset, Window: h.Window, Partial: h.Partial})
		return
	}
	s.mu.Lock()
	t := s.tails[string(h.ID)]
	if t != nil && h.T == wire.TTailClose {
		delete(s.tails, string(h.ID))
	}
	s.mu.Unlock()
	switch {
	case h.T == wire.TTailBefore:
		s.tailBefore(t, h)
	case t == nil:
	case h.T == wire.TTailPause:
		t.paused.Store(true)
		kick(t.poke)
	case h.T == wire.TTailResume:
		t.paused.Store(false)
		kick(t.poke)
	case h.T == wire.TTailClose:
		t.close()
	}
}

// --- bulk reads ---

func (s *session2) requestError(t string, rid json.RawMessage, kind string) {
	s.urgent(wire.ErrorMsg{T: t, RID: rid, Kind: kind})
}

func (s *session2) tailBefore(t *tail2, h wire.Header) {
	if t == nil {
		s.requestError(wire.TTailBeforeError, h.RID, wire.KindGone)
		return
	}
	if !s.request() {
		s.requestError(wire.TTailBeforeError, h.RID, wire.KindLimit)
		return
	}
	go func() {
		defer s.requestDone()
		select {
		case <-t.opened:
		case <-t.done:
		case <-s.ended:
			return
		}
		select {
		case <-t.done:
			s.requestError(wire.TTailBeforeError, h.RID, wire.KindGone)
			return
		default:
		}
		if t.t == nil {
			s.requestError(wire.TTailBeforeError, h.RID, wire.KindGone)
			return
		}
		pg, err := t.t.Before(h.Before, h.Bytes)
		if err != nil {
			s.requestError(wire.TTailBeforeError, h.RID, s.kind(err))
			return
		}
		s.stream(pg, wire.TTailBeforeData, wire.TTailBeforeError, h.RID, true)
	}()
}

func (s *session2) fileRead(h wire.Header) {
	if !s.request() {
		s.requestError(wire.TFileError, h.RID, wire.KindLimit)
		return
	}
	var offset int64
	if h.Offset != nil {
		offset = *h.Offset
	}
	go func() {
		defer s.requestDone()
		pg, err := s.srv.Tails.ReadRange(h.Path, offset, h.Len)
		if err != nil {
			s.requestError(wire.TFileError, h.RID, s.kind(err))
			return
		}
		s.stream(pg, wire.TFileData, wire.TFileError, h.RID, false)
	}()
}

// stream sends a pager's chunks in the bulk class, each read when the one
// before it is out.
func (s *session2) stream(pg Pager, dataT, errT string, rid json.RawMessage, lines bool) {
	sl := newSlot(classBulk)
	buf := make([]byte, tailChunk)
	for {
		c, err := pg.Next(buf)
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			s.requestError(errT, rid, s.kind(err))
			return
		}
		h := wire.DataMsg{T: dataT, RID: rid, Start: c.Start, End: c.End, Cont: c.Cont, EOF: c.EOF}
		if lines {
			h.Line = &c.Line
		}
		if !s.w.offer(sl, s.control(h, c.Data)...) || c.EOF {
			return
		}
	}
}

func (s *session2) fileList(h wire.Header) {
	if !s.request() {
		s.requestError(wire.TFileListError, h.RID, wire.KindLimit)
		return
	}
	go func() {
		defer s.requestDone()
		entries, err := s.srv.Tails.List(h.Dir)
		if err != nil {
			s.requestError(wire.TFileListError, h.RID, s.kind(err))
			return
		}
		if entries == nil {
			entries = []DirEntry{}
		}
		var body bytes.Buffer
		json.NewEncoder(&body).Encode(entries) //nolint:errcheck
		s.w.offer(newSlot(classBulk), s.control(wire.IDMsg{T: wire.TFileListData, RID: h.RID}, bytes.TrimSpace(body.Bytes()))...)
	}()
}
