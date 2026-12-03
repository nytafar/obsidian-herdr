package relay

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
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
	work    sync.WaitGroup // the writer, the pipes and the tails
	reading chan struct{}  // closed when the reader has returned; nil before run

	mu       sync.Mutex
	over     bool // being torn down: nothing new starts
	pipes    map[int]*pipe
	stopping int // closed pipes whose hc has not gone yet
	tails    map[string]*tail2
	requests int
}

// newSession2 starts the session's writer. Nothing is read yet: early
// answers may go out before the phone's first transport message.
func newSession2(srv *Server, device string, link Link, compress bool, log *slog.Logger) *session2 {
	s := &session2{
		srv: srv, device: device, link: link, log: log, compress: compress,
		ended: make(chan struct{}),
		pipes: map[int]*pipe{},
		tails: map[string]*tail2{},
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

// finish stops every pipe and tail and waits for them. The session must
// have ended.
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
		s.openPipe(h.Pipe)
	case wire.TPipeClose:
		s.mu.Lock()
		p := s.pipes[h.Pipe]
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

func (s *session2) openPipe(n int) {
	refuse := func(code int, why string) {
		s.urgent(wire.PipeMsg{T: wire.TPipeClosed, Pipe: n, Code: code, Reason: why})
	}
	if n < 1 || n > s.srv.MaxPipes {
		refuse(wire.CloseTooMany, "no such pipe")
		return
	}
	s.mu.Lock()
	switch {
	case s.over:
		s.mu.Unlock()
		return
	case s.pipes[n] != nil:
		s.mu.Unlock()
		s.urgent(wire.PipeMsg{T: wire.TPipeOpened, Pipe: n})
		return
	case len(s.pipes)+s.stopping >= 2*s.srv.MaxPipes:
		s.mu.Unlock()
		refuse(wire.CloseTooMany, "closed pipes are still stopping")
		return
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
		return
	}
	p := newPipe(s, n, child)
	s.mu.Lock()
	if s.over {
		s.mu.Unlock()
		child.stop()
		return
	}
	s.pipes[n] = p
	s.mu.Unlock()
	s.log.Info("pipe open", "pipe", n, "pid", child.cmd.Process.Pid)
	// Queued before the pump starts, and in a class above the pipe's data.
	s.urgent(wire.PipeMsg{T: wire.TPipeOpened, Pipe: n})
	p.start()
}

// toPipe hands the phone's bytes to pipe n's hc. Bytes for a pipe that is
// not open are dropped. An hc that has stopped reading holds the reader
// for at most PipeStall; then its pipe is closed, so it cannot hold the
// socket.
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
		s.closePipe(p, wire.CloseHcExited, "hc stopped reading", true)
	}
}

// closePipe ends a pipe: its number is free at once, what hc still had to
// say is dropped, and hc is stopped behind it. With notify the phone is
// told. Closing a pipe twice does nothing the second time.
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
		p.child.stop()
		<-p.pumped
		s.mu.Lock()
		s.stopping--
		s.mu.Unlock()
		s.log.Info("pipe closed", "pipe", p.n, "code", code, "reason", why, "hc", p.child.exitDesc)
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

// tail2 is one followed file on this socket.
type tail2 struct {
	s    *session2
	id   json.RawMessage
	t    Tail
	slot *slot
	done chan struct{}
	once sync.Once
}

func (t *tail2) close() {
	t.once.Do(func() {
		close(t.done)
		t.s.w.cancel(t.slot)
		t.t.Close() //nolint:errcheck
	})
}

func (s *session2) tailError(id json.RawMessage, kind string) {
	s.urgent(wire.ErrorMsg{T: wire.TTailError, ID: id, Kind: kind})
}

// kind names a library error for the wire; a closed library is an I/O
// error to the phone.
func (s *session2) kind(err error) string {
	k := s.srv.Tails.Kind(err)
	if k == "closed" || k == "" {
		return wire.KindIO
	}
	return k
}

func (s *session2) openTail(o wire.TailOpen) {
	key := string(o.ID)
	s.mu.Lock()
	old := s.tails[key]
	delete(s.tails, key)
	full := len(s.tails) >= maxTails
	over := s.over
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
	lt, err := s.srv.Tails.Open(opts)
	if err != nil {
		s.tailError(o.ID, s.kind(err))
		return
	}
	s.log.Debug("tail open", "path", o.Path)
	t := &tail2{s: s, id: o.ID, t: lt, slot: newSlot(classLive), done: make(chan struct{})}
	s.mu.Lock()
	if s.over {
		s.mu.Unlock()
		t.close()
		return
	}
	s.tails[key] = t
	s.mu.Unlock()
	s.work.Add(1)
	go t.follow()
}

// follow sends what the tail has, a chunk at a time, each read only when
// the one before it is out: the library keeps one offset, and a slow phone
// slows the reading.
func (t *tail2) follow() {
	s := t.s
	defer s.work.Done()
	buf := make([]byte, tailChunk)
	for {
		select {
		case <-t.t.Ready():
		case <-t.done:
			return
		}
		for {
			c, ok, err := t.t.Next(buf)
			if err != nil {
				select {
				case <-t.done: // closed under the read
				default:
					s.mu.Lock()
					if s.tails[string(t.id)] == t {
						delete(s.tails, string(t.id))
					}
					s.mu.Unlock()
					t.close()
					s.tailError(t.id, s.kind(err))
				}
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
		t.t.Pause()
	case h.T == wire.TTailResume:
		t.t.Resume()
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
