package relay

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/corecall"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// --- a phone speaking protocol 2 ---

var allCaps = []string{wire.CapPipes, wire.CapTail, wire.CapEarly, wire.CapCall, wire.CapDeflate}

// phone is a protocol 2 socket with a reader that sorts what arrives.
type phone struct {
	t  *testing.T
	s  *client.Session2
	ws *wsconn.Conn

	mu       sync.Mutex
	cond     *sync.Cond
	controls []client.Message
	used     []bool
	pipes    map[int][]byte
	seen     map[int]int // bytes that arrived, per pipe
	counts   map[string]int
	order    []string // what arrived, in order: a control's name, or "pipe<n>"
	err      error

	// lean keeps a flood out of memory: bodies are dropped, and a pipe's
	// bytes too once a megabyte of them waits.
	lean atomic.Bool
}

// dial2 dials offering both protocols, as a 0.11 phone does.
func (e *env) dial2() *wsconn.Conn {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, proto, err := client.DialOffer(ctx, e.url, nil, wire.Subprotocol2, wire.Subprotocol)
	if err != nil {
		e.t.Fatal(err)
	}
	if proto != 2 {
		e.t.Fatalf("the relay chose protocol %d", proto)
	}
	e.t.Cleanup(func() { c.WS.CloseNow() }) //nolint:errcheck
	return c
}

func hello2(ts int64, early *wire.Early) wire.Hello2 {
	return wire.Hello2{Device: "x", Client: "gjetr test", TS: ts, Caps: allCaps, Early: early}
}

// handshake2 runs the handshake and returns the session with nobody
// reading it yet.
func (e *env) handshake2(d device, hello wire.Hello2) (*client.Session2, *wsconn.Conn) {
	e.t.Helper()
	c := e.dial2()
	s, err := client.Open2(c, e.static.Public, d.key, hello)
	if err != nil {
		e.t.Fatalf("open: %v", err)
	}
	return s, c
}

// open2 runs the handshake and starts reading. The phone has not sent a
// transport message yet.
func (e *env) open2(d device, hello wire.Hello2) *phone {
	e.t.Helper()
	s, c := e.handshake2(d, hello)
	p := &phone{t: e.t, s: s, ws: c, pipes: map[int][]byte{}, seen: map[int]int{}, counts: map[string]int{}}
	p.cond = sync.NewCond(&p.mu)
	go p.read()
	return p
}

var pingN atomic.Int64

// live2 opens a socket and makes it a session: a ping, and its pong.
func (e *env) live2(d device) *phone {
	e.t.Helper()
	p := e.open2(d, hello2(0, nil))
	p.ping()
	return p
}

func (p *phone) read() {
	for {
		m, err := p.s.Next()
		p.mu.Lock()
		if err != nil {
			p.err = err
			p.cond.Broadcast()
			p.mu.Unlock()
			return
		}
		lean := p.lean.Load()
		if m.Pipe > 0 {
			p.seen[m.Pipe] += len(m.Data)
			if !lean || len(p.pipes[m.Pipe]) < 1<<20 {
				p.pipes[m.Pipe] = append(p.pipes[m.Pipe], m.Data...)
			}
			if !lean {
				p.order = append(p.order, "pipe"+string(rune('0'+m.Pipe)))
			}
		} else {
			p.counts[m.Header.T]++
			if lean {
				m.Body = nil
			}
			// Of a flood of file.data, the first few and the last are kept.
			if !lean || m.Header.T != wire.TFileData || m.Header.EOF || p.counts[m.Header.T] <= 64 {
				p.controls = append(p.controls, m)
				p.used = append(p.used, false)
				p.order = append(p.order, m.Header.T)
			}
		}
		p.cond.Broadcast()
		p.mu.Unlock()
	}
}

// until waits for ok to hold, checking whenever something arrives.
func (p *phone) until(what string, ok func() bool) {
	p.t.Helper()
	timeout := time.AfterFunc(5*time.Second, func() {
		p.mu.Lock()
		p.cond.Broadcast()
		p.mu.Unlock()
	})
	defer timeout.Stop()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if p.err != nil {
			p.t.Fatalf("waiting for %s: the socket ended: %v (got %v)", what, p.err, p.order)
		}
		if time.Now().After(deadline) {
			p.t.Fatalf("no %s within 5 s (got %v)", what, p.order)
		}
		p.cond.Wait()
	}
}

func (p *phone) ctl(header any) {
	p.t.Helper()
	if err := p.s.Control(header); err != nil {
		p.t.Fatalf("send: %v", err)
	}
}

// h builds a control header from pairs.
func h(t string, kv ...any) map[string]any {
	m := map[string]any{"t": t}
	for i := 0; i+1 < len(kv); i += 2 {
		m[kv[i].(string)] = kv[i+1]
	}
	return m
}

// got returns the next control message named t that match accepts and no
// earlier call has taken.
func (p *phone) got(t string, match func(client.Message) bool) client.Message {
	p.t.Helper()
	var out client.Message
	p.mu.Lock()
	defer p.mu.Unlock()
	p.until(t, func() bool {
		for i, m := range p.controls {
			if !p.used[i] && m.Header.T == t && (match == nil || match(m)) {
				p.used[i] = true
				out = m
				return true
			}
		}
		return false
	})
	return out
}

func byID(id string) func(client.Message) bool {
	return func(m client.Message) bool { return string(m.Header.ID) == id || string(m.Header.RID) == id }
}

func byPipe(n int) func(client.Message) bool {
	return func(m client.Message) bool { return m.Header.Pipe == n }
}

// ping sends a ping and waits for its pong.
func (p *phone) ping() {
	p.t.Helper()
	n := pingN.Add(1)
	p.ctl(h(wire.TPing, "n", n))
	want, _ := json.Marshal(n)
	p.got(wire.TPong, func(m client.Message) bool { return string(m.Header.N) == string(want) })
}

// openPipe opens pipe n and waits for the relay to say so.
func (p *phone) openPipe(n int) {
	p.t.Helper()
	p.ctl(h(wire.TPipeOpen, "pipe", n))
	p.got(wire.TPipeOpened, byPipe(n))
}

func (p *phone) write(n int, data string) {
	p.t.Helper()
	if err := p.s.PipeWrite(n, []byte(data)); err != nil {
		p.t.Fatalf("pipe write: %v", err)
	}
}

// pipe waits for count bytes of pipe n and takes them.
func (p *phone) pipe(n, count int) string {
	p.t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.until("pipe data", func() bool { return len(p.pipes[n]) >= count })
	out := string(p.pipes[n][:count])
	p.pipes[n] = p.pipes[n][count:]
	return out
}

// count is how many controls named t have arrived.
func (p *phone) count(t string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.counts[t]
}

// none fails if a control named t has arrived.
func (p *phone) none(t string) {
	p.t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, m := range p.controls {
		if m.Header.T == t {
			p.t.Fatalf("an unexpected %s: %s", t, m.RawHeader)
		}
	}
}

// code waits for the socket to end and returns its close code.
func (p *phone) code() int {
	p.t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	deadline := time.Now().Add(8 * time.Second)
	timeout := time.AfterFunc(8*time.Second, func() {
		p.mu.Lock()
		p.cond.Broadcast()
		p.mu.Unlock()
	})
	defer timeout.Stop()
	for p.err == nil {
		if time.Now().After(deadline) {
			p.t.Fatalf("the socket did not end within 8 s (got %v)", p.order)
		}
		p.cond.Wait()
	}
	return int(websocket.CloseStatus(p.err))
}

// alive2 fails unless the socket still answers.
func (p *phone) alive2() {
	p.t.Helper()
	p.ping()
}

// --- a core for the relay's own calls ---

// fakeCore stands in for the relay's plain-mode `hc connect`.
type fakeCore struct {
	calls  atomic.Int32
	starts atomic.Int32
	// result returns the result JSON for a method.
	result func(method string, params json.RawMessage) string
}

func (f *fakeCore) start() (*corecall.Proc, error) {
	f.starts.Add(1)
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	go func() {
		sc := bufio.NewScanner(inR)
		for sc.Scan() {
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			if json.Unmarshal(sc.Bytes(), &req) != nil {
				continue
			}
			f.calls.Add(1)
			res := `{"method":"` + req.Method + `"}`
			if f.result != nil {
				res = f.result(req.Method, req.Params)
			}
			io.WriteString(outW, `{"id":`+string(req.ID)+`,"jsonrpc":"2.0","result":`+res+"}\n") //nolint:errcheck
		}
		outW.Close()
	}()
	return &corecall.Proc{In: inW, Out: outR, Stop: func() { inW.Close(); outW.Close() }}, nil
}

func withCore(f *fakeCore) option { return func(s *Server) { s.StartCore = f.start } }

// --- a transcript reader with the library's behaviour, in memory ---

var (
	errTForbidden = errors.New("fake: forbidden")
	errTNotFound  = errors.New("fake: not found")
	errTBadOffset = errors.New("fake: bad offset")
	errTTooLarge  = errors.New("fake: too large")
	errTClosed    = errors.New("fake: closed")
)

// fakeTails serves files under /t/ from memory. /t/big reads as zeros of
// any length, and /t/endless as zeros until stop is closed. Every call
// that names /t/stuck (or lists /t/stuck) hangs until release is closed.
type fakeTails struct {
	mu      sync.Mutex
	files   map[string][]byte
	tails   map[*fakeTail]struct{}
	opens   []TailOptions
	denied  map[string]bool
	stop    chan struct{}
	release chan struct{}
	freed   sync.Once
}

// free lets every call that hangs on /t/stuck return.
func (f *fakeTails) free() { f.freed.Do(func() { close(f.release) }) }

func newFakeTails() *fakeTails {
	return &fakeTails{files: map[string][]byte{}, tails: map[*fakeTail]struct{}{}, denied: map[string]bool{},
		stop: make(chan struct{}), release: make(chan struct{})}
}

// deny makes path forbidden from now on, as a file swapped for a link out
// of the roots is, and wakes its tails.
func (f *fakeTails) deny(path string) {
	f.mu.Lock()
	f.denied[path] = true
	for t := range f.tails {
		if t.path == path {
			kick(t.ready)
		}
	}
	f.mu.Unlock()
}

func (f *fakeTails) opened() []TailOptions {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]TailOptions(nil), f.opens...)
}

func withTails(f *fakeTails) option { return func(s *Server) { s.Tails = f } }

// add appends to a file, making it if needed, and wakes its tails.
func (f *fakeTails) add(path, data string) {
	f.mu.Lock()
	f.files[path] = append(f.files[path], data...)
	for t := range f.tails {
		if t.path == path {
			kick(t.ready)
		}
	}
	f.mu.Unlock()
}

func (f *fakeTails) open() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.tails)
}

func fakeEpoch(content []byte) string {
	if i := bytes.IndexByte(content, '\n'); i >= 0 {
		return "e:" + string(content[:min(i, 16)])
	}
	return ""
}

func lineStart(content []byte, x int64) int64 {
	return int64(bytes.LastIndexByte(content[:x], '\n') + 1)
}

func (f *fakeTails) check(path string) ([]byte, error) {
	if !strings.HasPrefix(path, "/t/") || f.denied[path] {
		return nil, errTForbidden
	}
	content, ok := f.files[path]
	if !ok {
		return nil, errTNotFound
	}
	return content, nil
}

func (f *fakeTails) Open(o TailOptions) (Tail, error) {
	if o.Path == "/t/stuck" {
		<-f.release
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.opens = append(f.opens, o)
	if _, err := f.check(o.Path); err != nil {
		return nil, err
	}
	t := &fakeTail{f: f, path: o.Path, o: o, ready: make(chan struct{}, 1)}
	f.tails[t] = struct{}{}
	kick(t.ready)
	return t, nil
}

func (f *fakeTails) ReadRange(path string, offset, n int64) (Pager, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if n > 32<<20 {
		return nil, errTTooLarge
	}
	if path == "/t/big" {
		return &fakePager{zeros: true, pos: offset, end: offset + n}, nil
	}
	if path == "/t/endless" {
		return &fakePager{zeros: true, pos: offset, end: 1 << 60, stop: f.stop}, nil
	}
	content, err := f.check(path)
	if err != nil {
		return nil, err
	}
	start := min(offset, int64(len(content)))
	end := min(offset+n, int64(len(content)))
	return &fakePager{data: content, pos: start, end: end}, nil
}

func (f *fakeTails) List(dir string) ([]DirEntry, error) {
	if dir == "/t/stuck" {
		<-f.release
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if dir != "/t" {
		return nil, errTForbidden
	}
	var out []DirEntry
	for p, c := range f.files {
		out = append(out, DirEntry{Name: strings.TrimPrefix(p, "/t/"), Size: int64(len(c))})
	}
	return out, nil
}

func (f *fakeTails) Kind(err error) string {
	switch {
	case errors.Is(err, errTForbidden):
		return "forbidden"
	case errors.Is(err, errTNotFound):
		return "not_found"
	case errors.Is(err, errTBadOffset):
		return "bad_offset"
	case errors.Is(err, errTTooLarge):
		return "too_large"
	case errors.Is(err, errTClosed):
		return "closed"
	}
	return "io"
}

type fakeTail struct {
	f     *fakeTails
	path  string
	o     TailOptions
	ready chan struct{}

	// Guarded by f.mu.
	started bool
	first   bool
	restart bool
	sent    int64
	paused  bool
	closed  bool
}

func (t *fakeTail) Ready() <-chan struct{} { return t.ready }

func (t *fakeTail) Next(buf []byte) (Chunk, bool, error) {
	t.f.mu.Lock()
	defer t.f.mu.Unlock()
	if t.closed {
		return Chunk{}, false, errTClosed
	}
	if t.f.denied[t.path] {
		return Chunk{}, false, errTForbidden
	}
	if t.paused {
		return Chunk{}, false, nil
	}
	content := t.f.files[t.path]
	complete := int64(bytes.LastIndexByte(content, '\n') + 1)
	epoch := fakeEpoch(content)
	window := t.o.Window
	if window == 0 {
		window = defaultWindow
	}
	if !t.started {
		t.started, t.first = true, true
		o := t.o
		fits := o.HasCursor && o.Epoch == epoch && o.Offset <= complete && (o.Offset == 0 || content[o.Offset-1] == '\n') && complete-o.Offset <= window
		if fits {
			t.sent = o.Offset
		} else {
			t.restart = true
			t.sent = lineStart(content, max(0, complete-window))
		}
	}
	line := int64(bytes.Count(content[:t.sent], []byte{'\n'}))
	if t.sent < complete {
		data := content[t.sent:min(complete, t.sent+int64(len(buf)))]
		cont := data[len(data)-1] != '\n'
		if i := bytes.LastIndexByte(data, '\n'); cont && i >= 0 {
			data, cont = data[:i+1], false
		}
		c := Chunk{Epoch: epoch, Start: t.sent, End: t.sent + int64(len(data)), Line: line, Restart: t.restart, Cont: cont, Data: buf[:copy(buf, data)]}
		c.EOF = c.End == complete
		t.sent, t.restart, t.first = c.End, false, false
		return c, true, nil
	}
	if t.first {
		t.first = false
		c := Chunk{Epoch: epoch, Start: t.sent, End: t.sent, Line: line, Restart: t.restart, EOF: true, Data: buf[:0]}
		t.restart = false
		return c, true, nil
	}
	return Chunk{}, false, nil
}

func (t *fakeTail) Before(before, n int64) (Pager, error) {
	t.f.mu.Lock()
	defer t.f.mu.Unlock()
	content := t.f.files[t.path]
	if before < 0 || before > int64(len(content)) || (before > 0 && content[before-1] != '\n') {
		return nil, errTBadOffset
	}
	start := lineStart(content, max(0, before-n))
	return &fakePager{data: content, pos: start, end: before, lines: true}, nil
}

func (t *fakeTail) Pause() {
	t.f.mu.Lock()
	t.paused = true
	t.f.mu.Unlock()
}

func (t *fakeTail) Resume() {
	t.f.mu.Lock()
	t.paused = false
	t.f.mu.Unlock()
	kick(t.ready)
}

func (t *fakeTail) Close() error {
	t.f.mu.Lock()
	t.closed = true
	delete(t.f.tails, t)
	t.f.mu.Unlock()
	return nil
}

type fakePager struct {
	data     []byte
	zeros    bool
	pos, end int64
	lines    bool
	done     bool
	stop     chan struct{} // when set: the read ends once it is closed
}

func (p *fakePager) Next(buf []byte) (Chunk, error) {
	if p.done {
		return Chunk{}, io.EOF
	}
	if p.stop != nil {
		select {
		case <-p.stop:
			p.end = p.pos
		default:
		}
	}
	n := min(int64(len(buf)), p.end-p.pos)
	c := Chunk{Start: p.pos, End: p.pos + n, Data: buf[:n]}
	if p.zeros {
		clear(c.Data)
	} else {
		copy(c.Data, p.data[p.pos:p.pos+n])
		if p.lines {
			c.Line = int64(bytes.Count(p.data[:p.pos], []byte{'\n'}))
			c.Cont = n > 0 && c.Data[n-1] != '\n'
		}
	}
	p.pos = c.End
	c.EOF = p.pos == p.end
	p.done = c.EOF
	return c, nil
}
