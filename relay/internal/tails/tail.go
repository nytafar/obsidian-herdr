package tails

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"sync"
)

// Chunk is one piece of a file, for one tail.data, tail.before.data or
// file.data message.
type Chunk struct {
	// Epoch of the file the bytes come from.
	Epoch string
	// Start and End are the byte range of Data in the file, End exclusive.
	Start, End int64
	// Line is the index, from 0, of the line that holds byte Start. Not set
	// for ReadRange.
	Line int64
	// Restart: the reader drops what it holds for this tail; this chunk
	// starts the newest window.
	Restart bool
	// Cont: Data ends inside a line that goes on in the next chunk.
	Cont bool
	// EOF: this chunk reaches the end of the complete lines as they were
	// (for a page, the end of the page).
	EOF bool
	// Partial: Data is the unterminated last line (its first PartialMax
	// bytes), not complete lines. It does not move the cursor; an empty one
	// clears the one before.
	Partial bool
	// Data aliases the buffer passed in.
	Data []byte
}

// OpenOptions are a tail.open's fields.
type OpenOptions struct {
	Path string
	// HasCursor with Epoch and Offset is the phone's cursor.
	HasCursor bool
	Epoch     string
	Offset    int64
	// Window is how many bytes of the newest lines a restart sends: 0 means
	// DefaultWindow, and it is held between MinWindow and MaxWindow.
	Window int64
	// Partial asks for the unterminated last line as Partial chunks.
	Partial bool
}

// Tail follows one file for one reader. Its methods are safe for concurrent
// use.
type Tail struct {
	s      *Service
	e      *entry
	path   string
	loc    located // where path lies, for the watcher's stat
	ready  chan struct{}
	window int64
	want   bool // partial lines wanted

	sigMu       sync.Mutex // guards sending on and closing ready
	readyClosed bool

	// done is closed first thing in Close, without t.mu, so a Next waiting
	// for a slot or working on the file gives up.
	done      chan struct{}
	closeOnce sync.Once

	mu       sync.Mutex
	cursor   OpenOptions
	answered bool   // the open has been answered
	epoch    string // of what was sent
	gen      uint64 // the entry's gen when last read
	sent     int64  // the offset sent up to; always a line start or inside a Cont line
	line     int64  // the line that holds byte sent
	restart  bool   // the next chunk carries Restart
	pStart   int64  // the last Partial sent: its start, or -1
	pLen     int64  // and its length
	paused   bool
	closed   bool
}

// Open starts following a file. The path check runs here, so a refusal is
// returned at once (ErrForbidden, ErrNotFound); every later read checks
// again. The first Next answers the open: what follows a fitting cursor, or
// Restart and the newest window, always at least one chunk. ErrLimit when
// Config.MaxTails tails are open already.
func (s *Service) Open(o OpenOptions) (*Tail, error) {
	s.mu.Lock()
	closed, full := s.closed, len(s.tails) >= s.maxTails
	s.mu.Unlock()
	if closed {
		return nil, ErrClosed
	}
	if full {
		return nil, ErrLimit
	}
	if err := s.acquire(nil); err != nil {
		return nil, err
	}
	f, loc, err := s.roots.open(o.Path, fileKind)
	s.release()
	if err != nil {
		return nil, err
	}
	f.Close()
	w := o.Window
	if w == 0 {
		w = DefaultWindow
	}
	w = max(MinWindow, min(MaxWindow, w))
	t := &Tail{
		s:      s,
		path:   loc.clean,
		loc:    loc,
		ready:  make(chan struct{}, 1),
		done:   make(chan struct{}),
		window: w,
		want:   o.Partial,
		cursor: o,
		pStart: -1,
	}
	t.e = s.ref(loc.clean)
	s.mu.Lock()
	if s.closed || len(s.tails) >= s.maxTails {
		err := ErrClosed
		if !s.closed {
			err = ErrLimit
		}
		s.mu.Unlock()
		s.unref(t.e)
		return nil, err
	}
	s.tails[t] = struct{}{}
	s.mu.Unlock()
	s.subscribe(t)
	t.signal()
	return t, nil
}

// Ready fires when the tail may have something to send: after Open and
// Resume, and when the file changes. It holds at most one signal and never
// blocks the watcher. On a signal, call Next until it returns false. It is
// closed when the tail or the service is closed, which ends a range over it;
// Next then returns ErrClosed.
func (t *Tail) Ready() <-chan struct{} { return t.ready }

func (t *Tail) signal() {
	t.sigMu.Lock()
	defer t.sigMu.Unlock()
	if t.readyClosed {
		return
	}
	select {
	case t.ready <- struct{}{}:
	default:
	}
}

// stopper fires when the tail or the service closes.
func (t *Tail) stopper() stopper { return stopper{tail: t.done, svc: t.s.done} }

// closeReady closes Ready, once.
func (t *Tail) closeReady() {
	t.sigMu.Lock()
	defer t.sigMu.Unlock()
	if !t.readyClosed {
		t.readyClosed = true
		close(t.ready)
	}
}

// Pause stops following: Next returns nothing and the file is not looked at.
func (t *Tail) Pause() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.paused {
		return
	}
	t.paused = true
	t.s.unsubscribe(t)
}

// Resume follows again and signals Ready at once.
func (t *Tail) Resume() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || !t.paused {
		return
	}
	t.paused = false
	t.s.subscribe(t)
	t.signal()
}

// Close ends the tail: Ready is closed, and Next returns ErrClosed after. A
// Next or Before running at the time gives up rather than holding Close.
func (t *Tail) Close() error {
	t.closeOnce.Do(func() { close(t.done) })
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return nil
	}
	t.closed = true
	t.s.unsubscribe(t)
	t.s.mu.Lock()
	delete(t.s.tails, t)
	t.s.mu.Unlock()
	t.s.unref(t.e)
	t.closeReady()
	return nil
}

// Cursor is what the reader holds after every chunk without Cont or Partial
// has been applied: the epoch and the offset sent up to.
func (t *Tail) Cursor() (epoch string, offset int64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.epoch, t.sent
}

// Next returns the next chunk to send, read into buf (at most len(buf)
// bytes, which is the chunk limit), or false when there is nothing: the
// tail is paused, or the reader has every complete line and the partial line
// has not changed. A line longer than buf comes in several chunks with Cont.
// A partial line is never sent as complete.
//
// A file that was replaced, truncated or rotated is answered with Restart
// and the newest window. Errors: ErrClosed (also when the tail closes while
// Next waits or scans), ErrForbidden and ErrNotFound when the path no longer
// passes the check or is gone, ErrTooLarge for a file over
// Config.MaxFileSize, ErrLimit when its index finds no room in
// Config.MaxIndexBytes, or an I/O error. The tail stays usable after an
// error; the session decides whether to close it.
func (t *Tail) Next(buf []byte) (Chunk, bool, error) {
	if len(buf) == 0 {
		return Chunk{}, false, fmt.Errorf("tails: empty buffer")
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.s.isClosed() {
		return Chunk{}, false, ErrClosed
	}
	if t.paused {
		return Chunk{}, false, nil
	}
	if err := t.s.acquire(t.done); err != nil {
		return Chunk{}, false, err
	}
	defer t.s.release()
	var err error
	for range 4 {
		var c Chunk
		var ok bool
		c, ok, err = t.next(buf)
		if !errorsIsShort(err) {
			return c, ok, err
		}
	}
	return Chunk{}, false, fmt.Errorf("tails: file keeps changing: %w", err)
}

func (t *Tail) next(buf []byte) (Chunk, bool, error) {
	f, _, err := t.s.roots.open(t.path, fileKind)
	if err != nil {
		return Chunk{}, false, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return Chunk{}, false, err
	}
	e := t.e
	st := t.stopper()
	if err := e.lock(st); err != nil {
		return Chunk{}, false, err
	}
	defer e.unlock()
	if err := t.s.sync(e, f, fi, st); err != nil {
		return Chunk{}, false, err
	}
	ix := &e.ix
	epoch := e.epoch
	if !t.answered {
		t.answered = true
		t.gen = e.gen
		c := t.cursor
		ok := false
		if c.HasCursor {
			ok, err = fits(ix, f, epoch, c.Epoch, c.Offset)
			if err != nil {
				t.answered = false
				return Chunk{}, false, err
			}
		}
		if ok && ix.complete-c.Offset <= t.window {
			_, line, err := ix.locate(f, c.Offset)
			if err != nil {
				t.answered = false
				return Chunk{}, false, err
			}
			t.epoch, t.sent, t.line = epoch, c.Offset, line
		} else if err := t.restartAt(ix, f, epoch); err != nil {
			t.answered = false
			return Chunk{}, false, err
		}
		return t.chunk(f, ix, epoch, buf, true)
	}
	if t.gen != e.gen || t.epoch != epoch || t.sent > ix.complete {
		// Not the file that was being read: carry on only when it is the
		// same epoch and the offset sent up to is still a line start in it.
		t.gen = e.gen
		ok, err := fits(ix, f, epoch, t.epoch, t.sent)
		if err != nil {
			return Chunk{}, false, err
		}
		if ok {
			_, t.line, err = ix.locate(f, t.sent)
			if err != nil {
				return Chunk{}, false, err
			}
		} else {
			if err := t.restartAt(ix, f, epoch); err != nil {
				return Chunk{}, false, err
			}
			return t.chunk(f, ix, epoch, buf, true)
		}
	}
	if t.sent < ix.complete {
		return t.chunk(f, ix, epoch, buf, false)
	}
	if t.want {
		return t.partial(f, fi.Size(), ix, epoch, buf)
	}
	return Chunk{}, false, nil
}

// fits reports whether a cursor holds in the file: the epoch matches and is
// not empty, and the offset is a line start within the complete lines.
func fits(ix *index, r io.ReaderAt, epoch, cEpoch string, off int64) (bool, error) {
	if epoch == "" || cEpoch != epoch {
		return false, nil
	}
	return ix.isLineStart(r, off)
}

// restartAt moves the tail to the newest window, which starts at the line
// holding byte complete-window: a line longer than the window comes whole.
func (t *Tail) restartAt(ix *index, r io.ReaderAt, epoch string) error {
	start, line, err := ix.locate(r, max(0, ix.complete-t.window))
	if err != nil {
		return err
	}
	t.epoch, t.sent, t.line, t.restart = epoch, start, line, true
	t.pStart, t.pLen = -1, 0
	return nil
}

// chunk reads the next piece of complete lines from t.sent. always: send a
// chunk even when it is empty (to answer an open or carry Restart).
func (t *Tail) chunk(f *os.File, ix *index, epoch string, buf []byte, always bool) (Chunk, bool, error) {
	if t.sent >= ix.complete && !always && !t.restart {
		return Chunk{}, false, nil
	}
	data, cont, err := readLines(f, t.sent, ix.complete, buf)
	if err != nil {
		return Chunk{}, false, err
	}
	afterRead()
	if err := verify(f, epoch, t.sent+int64(len(data))); err != nil {
		return Chunk{}, false, err
	}
	c := Chunk{
		Epoch:   epoch,
		Start:   t.sent,
		End:     t.sent + int64(len(data)),
		Line:    t.line,
		Restart: t.restart,
		Cont:    cont,
		EOF:     t.sent+int64(len(data)) == ix.complete,
		Data:    data,
	}
	t.sent = c.End
	t.line += int64(bytes.Count(data, nl))
	t.restart = false
	return c, true, nil
}

// partial sends the unterminated last line when it differs from the last
// one sent. An empty one is sent only to clear one that was.
func (t *Tail) partial(f *os.File, size int64, ix *index, epoch string, buf []byte) (Chunk, bool, error) {
	start := ix.complete
	n := min(size-start, PartialMax, int64(len(buf)))
	if start == t.pStart && n == t.pLen {
		return Chunk{}, false, nil
	}
	if n == 0 && t.pLen == 0 {
		t.pStart = start
		return Chunk{}, false, nil
	}
	data := buf[:n]
	if got, err := f.ReadAt(data, start); int64(got) < n {
		if err == nil || err == io.EOF {
			err = errShort
		}
		return Chunk{}, false, err
	}
	if i := bytes.IndexByte(data, '\n'); i >= 0 {
		// A line completed between the scan and this read; it comes as a
		// line on the next look.
		data = data[:i]
		n = int64(i)
		t.signal()
	}
	if err := verify(f, epoch, start+n); err != nil {
		return Chunk{}, false, err
	}
	t.pStart, t.pLen = start, n
	return Chunk{Epoch: epoch, Start: start, End: start + n, Line: t.line, EOF: true, Partial: true, Data: data}, true, nil
}

// readLines reads [from, to) into buf and cuts it after the last newline
// that fits. When no newline fits (one line longer than buf) it returns as
// much as fits with cont set. to must be a line end or a known end.
func readLines(r io.ReaderAt, from, to int64, buf []byte) ([]byte, bool, error) {
	n := min(int64(len(buf)), to-from)
	data := buf[:n]
	if got, err := r.ReadAt(data, from); int64(got) < n {
		if err == nil || err == io.EOF {
			err = errShort
		}
		return nil, false, err
	}
	if from+n == to {
		return data, false, nil
	}
	if i := bytes.LastIndexByte(data, '\n'); i >= 0 {
		return data[:i+1], false, nil
	}
	return data, true, nil
}

// afterRead runs between a read and its verify; tests change the file there.
var afterRead = func() {}

// verify looks at the open file again after a read: still at least end
// bytes, and the same epoch. A file truncated and written again during the
// read fails here and the read is done over (errShort), so bytes of one file
// are never sent under another's epoch.
func verify(f *os.File, epoch string, end int64) error {
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if fi.Size() < end {
		return errShort
	}
	ep, err := epochOf(f, fi.Size())
	if err != nil {
		return err
	}
	if ep != epoch {
		return errShort
	}
	return nil
}

// Before pages backwards from a line start of the tail's file: whole lines
// ending at before, at least bytes of them (DefaultBefore when 0, at most
// MaxBefore), starting at a line start. ErrGone when the file is not the one
// the tail has sent from, ErrBadOffset when before is not a line start;
// ErrTooLarge and ErrLimit as for Next.
func (t *Tail) Before(before, nbytes int64) (*Pager, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.s.isClosed() {
		return nil, ErrClosed
	}
	if nbytes <= 0 {
		nbytes = DefaultBefore
	}
	nbytes = min(nbytes, MaxBefore)
	if err := t.s.acquire(t.done); err != nil {
		return nil, err
	}
	defer t.s.release()
	for range 4 {
		p, err := t.before(before, nbytes)
		if !errorsIsShort(err) {
			return p, err
		}
	}
	return nil, ErrGone
}

func (t *Tail) before(before, nbytes int64) (*Pager, error) {
	f, _, err := t.s.roots.open(t.path, fileKind)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	e := t.e
	st := t.stopper()
	if err := e.lock(st); err != nil {
		return nil, err
	}
	defer e.unlock()
	if err := t.s.sync(e, f, fi, st); err != nil {
		return nil, err
	}
	if !t.answered || e.epoch == "" || e.epoch != t.epoch {
		return nil, ErrGone
	}
	ok, err := e.ix.isLineStart(f, before)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrBadOffset
	}
	start, line, err := e.ix.locate(f, max(0, before-nbytes))
	if err != nil {
		return nil, err
	}
	return &Pager{s: t.s, path: t.path, epoch: e.epoch, pos: start, end: before, line: line, lines: true}, nil
}

// Pager hands out a fixed byte range of a file in chunks, checking on every
// read that the file is still the one it was made for. One goroutine at a
// time.
type Pager struct {
	s     *Service
	path  string
	epoch string
	pos   int64
	end   int64
	line  int64
	lines bool // cut at line ends and count lines
	done  bool
}

// Next returns the next chunk, read into buf. The last chunk has EOF set;
// after it Next returns io.EOF. An empty range gives one empty chunk with
// EOF. ErrGone when the file has been replaced or truncated since.
func (p *Pager) Next(buf []byte) (Chunk, error) {
	if p.done {
		return Chunk{}, io.EOF
	}
	if len(buf) == 0 {
		return Chunk{}, fmt.Errorf("tails: empty buffer")
	}
	if err := p.s.acquire(nil); err != nil {
		return Chunk{}, err
	}
	defer p.s.release()
	f, _, err := p.s.roots.open(p.path, fileKind)
	if err != nil {
		return Chunk{}, err
	}
	defer f.Close()
	var data []byte
	cont := false
	if p.lines {
		data, cont, err = readLines(f, p.pos, p.end, buf)
	} else {
		n := min(int64(len(buf)), p.end-p.pos)
		data = buf[:n]
		var got int
		got, err = f.ReadAt(data, p.pos)
		if int64(got) == n {
			err = nil
		} else if err == nil || err == io.EOF {
			err = errShort
		}
	}
	if err == nil {
		afterRead()
		err = verify(f, p.epoch, p.pos+int64(len(data)))
	}
	if errorsIsShort(err) {
		return Chunk{}, ErrGone
	}
	if err != nil {
		return Chunk{}, err
	}
	c := Chunk{Epoch: p.epoch, Start: p.pos, End: p.pos + int64(len(data)), Cont: cont, Data: data}
	if p.lines {
		c.Line = p.line
		p.line += int64(bytes.Count(data, nl))
	}
	p.pos = c.End
	c.EOF = p.pos == p.end
	p.done = c.EOF
	return c, nil
}

// Range is the byte range a Pager covers.
func (p *Pager) Range() (start, end int64) { return p.pos, p.end }

// ReadRange serves file.read: the bytes [offset, offset+n) of a transcript,
// cut to the file's size, in chunks, not aligned to lines. n over MaxRead is
// ErrTooLarge. The pager fails with ErrGone if the file is replaced while it
// is read.
func (s *Service) ReadRange(path string, offset, n int64) (*Pager, error) {
	if s.isClosed() {
		return nil, ErrClosed
	}
	if n > MaxRead {
		return nil, ErrTooLarge
	}
	if offset < 0 || n < 0 {
		return nil, ErrBadOffset
	}
	if err := s.acquire(nil); err != nil {
		return nil, err
	}
	defer s.release()
	f, loc, err := s.roots.open(path, fileKind)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	ep, err := epochOf(f, fi.Size())
	if err != nil {
		return nil, err
	}
	start := min(offset, fi.Size())
	end := min(offset+n, fi.Size())
	if end < start {
		end = start
	}
	return &Pager{s: s, path: loc.clean, epoch: ep, pos: start, end: end}, nil
}

// Entry is one name in a listed folder.
type Entry struct {
	Name string `json:"name"`
	Dir  bool   `json:"dir"`
	Size int64  `json:"size"`
}

// List serves file.list: the entries of a folder under the roots (a root
// itself included), sorted by name, at most MaxList. Dir and Size are of the
// entry itself; a symlink is neither followed nor marked a folder.
func (s *Service) List(dir string) ([]Entry, error) {
	if err := s.acquire(nil); err != nil {
		return nil, err
	}
	defer s.release()
	return s.roots.list(dir)
}
