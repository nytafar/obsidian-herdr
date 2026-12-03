package tails

import (
	"container/list"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Defaults. The wire's limits are the session's to announce; these are what
// this package does when asked for nothing else.
const (
	DefaultPoll     = 50 * time.Millisecond
	DefaultMaxFiles = 64
	DefaultWindow   = 256 << 10
	MinWindow       = 4 << 10
	MaxWindow       = 4 << 20
	DefaultBefore   = 512 << 10
	MaxBefore       = 8 << 20
	MaxRead         = 32 << 20
	PartialMax      = 16 << 10
	// MaxList is the most entries List returns.
	MaxList = 10000
	// DefaultMaxTails is how many tails may be open at once in one service:
	// the session allows eight per socket and the relay eight sessions. It
	// is a backstop for the package on its own, not the wire's limit.
	DefaultMaxTails = 64
	// DefaultMaxConcurrent is how many file operations (Next, Before, a
	// Pager's Next, ReadRange, List, Check, Open's check) run at once; more
	// wait their turn. It bounds open descriptors and scans in flight.
	DefaultMaxConcurrent = 16
	// DefaultMaxFileSize is the largest transcript a tail follows or pages
	// through; past it Next and Before answer ErrTooLarge (kind
	// "too_large"). The spec sets no size limit of its own; this bounds the
	// first scan and the index of a planted (possibly sparse) file. Real
	// transcripts are far below it: the largest of 1,539 on the build host
	// was 46 MB, the spec benchmarks 50 MB, and 1 GiB is twenty times that.
	// Its index is 1 MiB, its first scan a fraction of a second when cached.
	DefaultMaxFileSize = 1 << 30
	// DefaultMaxIndexBytes is what all indexes together may take, of files
	// followed or idle: thirty-two of the largest files, or hundreds of
	// real ones. Idle indexes are dropped to make room, oldest first; when
	// the followed ones alone fill it, the read that would grow an index
	// answers ErrLimit.
	DefaultMaxIndexBytes = 32 << 20
)

// Config configures a Service.
type Config struct {
	// Roots are the transcript roots, absolute. Empty means the service
	// refuses every path. DefaultRoots gives the agents' own folders.
	Roots []string
	// Poll is how often followed files are looked at; DefaultPoll when 0.
	Poll time.Duration
	// MaxFiles is how many indexes of files no tail follows are kept;
	// DefaultMaxFiles when 0.
	MaxFiles int
	// MaxTails is how many tails may be open at once; Open answers
	// ErrLimit beyond it. DefaultMaxTails when 0.
	MaxTails int
	// MaxConcurrent is how many file operations run at once; the rest wait,
	// and give up with ErrClosed when their tail or the service closes.
	// DefaultMaxConcurrent when 0.
	MaxConcurrent int
	// MaxFileSize is the largest file a tail scans; DefaultMaxFileSize when
	// 0.
	MaxFileSize int64
	// MaxIndexBytes bounds the memory of all indexes together;
	// DefaultMaxIndexBytes when 0.
	MaxIndexBytes int64
}

// DefaultRoots are the folders the agents keep their transcripts in:
// Claude's projects ($CLAUDE_CONFIG_DIR, else ~/.claude) and Codex's sessions
// ($CODEX_HOME, else ~/.codex). getenv is os.Getenv in the relay.
func DefaultRoots(home string, getenv func(string) string) []string {
	claude := getenv("CLAUDE_CONFIG_DIR")
	if claude == "" {
		claude = filepath.Join(home, ".claude")
	}
	codex := getenv("CODEX_HOME")
	if codex == "" {
		codex = filepath.Join(home, ".codex")
	}
	return []string{filepath.Join(claude, "projects"), filepath.Join(codex, "sessions")}
}

// Service reads transcripts under its roots. It is safe for concurrent use.
type Service struct {
	roots    roots
	poll     time.Duration
	maxFiles int
	maxTails int
	maxSize  int64
	maxIndex int64
	work     chan struct{} // a slot per file operation running

	mu      sync.Mutex
	closed  bool
	entries map[string]*entry
	idle    *list.List // of *entry with no tail, most recent at the front
	ixBytes int64      // what all entries' indexes are charged, at most maxIndex
	watch   map[string]*watched
	tails   map[*Tail]struct{}

	kick chan struct{}
	done chan struct{}
	wg   sync.WaitGroup
}

// New starts a service. Its watcher goroutine sleeps while nothing is
// followed.
func New(cfg Config) (*Service, error) {
	return newService(cfg, hostRules)
}

func newService(cfg Config, r rules) (*Service, error) {
	rs, err := newRoots(cfg.Roots, r)
	if err != nil {
		return nil, err
	}
	s := &Service{
		roots:    rs,
		poll:     cfg.Poll,
		maxFiles: cfg.MaxFiles,
		entries:  map[string]*entry{},
		idle:     list.New(),
		watch:    map[string]*watched{},
		tails:    map[*Tail]struct{}{},
		kick:     make(chan struct{}, 1),
		done:     make(chan struct{}),
	}
	if s.poll <= 0 {
		s.poll = DefaultPoll
	}
	if s.maxFiles <= 0 {
		s.maxFiles = DefaultMaxFiles
	}
	s.maxTails = cfg.MaxTails
	if s.maxTails <= 0 {
		s.maxTails = DefaultMaxTails
	}
	conc := cfg.MaxConcurrent
	if conc <= 0 {
		conc = DefaultMaxConcurrent
	}
	s.work = make(chan struct{}, conc)
	s.maxSize = cfg.MaxFileSize
	if s.maxSize <= 0 {
		s.maxSize = DefaultMaxFileSize
	}
	s.maxIndex = cfg.MaxIndexBytes
	if s.maxIndex <= 0 {
		s.maxIndex = DefaultMaxIndexBytes
	}
	s.wg.Add(1)
	go s.loop()
	return s, nil
}

// Close stops the watcher and ends every tail: their Next returns ErrClosed
// and their Ready channels are closed, so a waiting session notices and a
// range over Ready ends. Close waits for the watcher to stop.
func (s *Service) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	close(s.done)
	tails := make([]*Tail, 0, len(s.tails))
	for t := range s.tails {
		tails = append(tails, t)
	}
	s.watch = map[string]*watched{}
	s.mu.Unlock()
	s.wg.Wait()
	for _, t := range tails {
		t.closeReady()
	}
	return nil
}

func (s *Service) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// acquire takes a slot for one file operation, waiting while all are taken.
// It gives up with ErrClosed when the service closes or stop (nil: never)
// does. Every acquire is paired with a release.
func (s *Service) acquire(stop <-chan struct{}) error {
	select {
	case <-s.done:
		return ErrClosed
	case <-stop:
		return ErrClosed
	default:
	}
	select {
	case s.work <- struct{}{}:
		return nil
	case <-s.done:
		return ErrClosed
	case <-stop:
		return ErrClosed
	}
}

func (s *Service) release() { <-s.work }

// Check reports whether a path would be served, without reading it: nil,
// ErrForbidden or ErrNotFound (or an I/O error; ErrClosed after Close). It
// opens the file the way every read does.
func (s *Service) Check(path string) error {
	if err := s.acquire(nil); err != nil {
		return err
	}
	defer s.release()
	f, _, err := s.roots.open(path, fileKind)
	if err != nil {
		return err
	}
	return f.Close()
}

// entry is what is known of one file: its epoch, identity and index. Tails
// on the same path share it.
type entry struct {
	key string

	// lk is the entry's lock, a channel so a wait for it can give up when
	// the tail or the service closes (lock).
	lk    chan struct{}
	epoch string
	ident os.FileInfo
	ix    index
	gen   uint64 // counts resets of the index

	// guarded by Service.mu
	refs    int
	elem    *list.Element
	charged int64 // what ix is counted for in Service.ixBytes
}

// stopper ends a wait or a scan when its tail (nil: none) or the service
// closes.
type stopper struct {
	tail, svc <-chan struct{}
}

func (st stopper) err() error {
	select {
	case <-st.tail:
		return ErrClosed
	case <-st.svc:
		return ErrClosed
	default:
		return nil
	}
}

// lock takes the entry's lock, or gives up with ErrClosed when st fires.
func (e *entry) lock(st stopper) error {
	if err := st.err(); err != nil {
		return err
	}
	select {
	case e.lk <- struct{}{}:
		return nil
	case <-st.tail:
		return ErrClosed
	case <-st.svc:
		return ErrClosed
	}
}

func (e *entry) unlock() { <-e.lk }

// sync brings the entry up to the open file f with stat fi. It resets the
// index when the file is not the one indexed: another identity, another
// epoch, or shorter than what was scanned. A file over the size limit is
// ErrTooLarge and is not read. The scan stops between reads when st fires,
// keeping what it has scanned, and grows the index only as far as the
// service's budget allows (ErrLimit). The entry's lock is held.
func (s *Service) sync(e *entry, f *os.File, fi os.FileInfo, st stopper) error {
	if fi.Size() > s.maxSize {
		return ErrTooLarge
	}
	ep, err := epochOf(f, fi.Size())
	if err != nil {
		e.ident = nil
		return err
	}
	if e.ident == nil || ep != e.epoch || !os.SameFile(e.ident, fi) || fi.Size() < e.ix.scanned {
		e.ix = index{}
		e.epoch = ep
		e.gen++
		s.charge(e, 0)
	}
	e.ident = fi
	err = e.ix.scan(f, fi.Size(), scanHooks{
		stop: st.err,
		grow: func(bytes int64) error { return s.charge(e, bytes) },
	})
	if errors.Is(err, ErrClosed) || errors.Is(err, ErrLimit) {
		// Stopped or refused room: what was scanned holds for this file.
		return err
	}
	if err != nil {
		e.ident = nil
		return err
	}
	return nil
}

// charge counts e's index at bytes. To make room it drops idle indexes, the
// least recently used first; when the followed ones alone leave no room it
// answers ErrLimit and charges nothing. Shrinking always succeeds.
func (s *Service) charge(e *entry, bytes int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.ixBytes-e.charged+bytes > s.maxIndex {
		back := s.idle.Back()
		if back == nil || back.Value.(*entry) == e {
			return ErrLimit
		}
		s.drop(s.idle.Remove(back).(*entry))
	}
	s.ixBytes += bytes - e.charged
	e.charged = bytes
	return nil
}

// drop forgets an idle entry and its index. s.mu is held.
func (s *Service) drop(old *entry) {
	old.elem = nil
	delete(s.entries, old.key)
	s.ixBytes -= old.charged
	old.charged = 0
}

// ref takes the entry for a path, creating it, and keeps it out of the LRU
// while referenced.
func (s *Service) ref(key string) *entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.entries[key]
	if e == nil {
		e = &entry{key: key, lk: make(chan struct{}, 1)}
		s.entries[key] = e
	}
	if e.elem != nil {
		s.idle.Remove(e.elem)
		e.elem = nil
	}
	e.refs++
	return e
}

// unref releases an entry; with no references it goes to the front of the
// LRU, and the LRU is cut to maxFiles.
func (s *Service) unref(e *entry) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e.refs--
	if e.refs > 0 {
		return
	}
	e.elem = s.idle.PushFront(e)
	for s.idle.Len() > s.maxFiles {
		s.drop(s.idle.Remove(s.idle.Back()).(*entry))
	}
}

// watched is one followed path.
type watched struct {
	loc  located
	size int64
	mod  time.Time
	fi   os.FileInfo // nil when the last stat failed
	subs map[*Tail]struct{}
}

// rootStat is the watcher's look at a followed file: a stat through os.Root
// on its root, so a symlink out of the root is never followed, not even to
// read its size. A variable so tests can watch how it is called.
var rootStat = func(r *os.Root, rel string) (os.FileInfo, error) { return r.Stat(rel) }

// statIn stats one followed file through its root.
func statIn(loc located) (os.FileInfo, error) {
	r, err := os.OpenRoot(loc.dir)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return rootStat(r, loc.rel)
}

// subscribe makes the watcher signal t when its file changes. The first
// stat of a path runs without the service's lock.
func (s *Service) subscribe(t *Tail) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if w := s.watch[t.path]; w != nil {
		w.subs[t] = struct{}{}
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	fi, err := statIn(t.loc)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	w := s.watch[t.path]
	if w == nil {
		w = &watched{loc: t.loc, size: -1, subs: map[*Tail]struct{}{}}
		if err == nil {
			w.fi, w.size, w.mod = fi, fi.Size(), fi.ModTime()
		}
		s.watch[t.path] = w
		if len(s.watch) == 1 {
			select {
			case s.kick <- struct{}{}:
			default:
			}
		}
	}
	w.subs[t] = struct{}{}
}

func (s *Service) unsubscribe(t *Tail) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w := s.watch[t.path]; w != nil {
		delete(w.subs, t)
		if len(w.subs) == 0 {
			delete(s.watch, t.path)
		}
	}
}

// loop polls followed files every s.poll, and sleeps while there are none.
func (s *Service) loop() {
	defer s.wg.Done()
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	for {
		s.mu.Lock()
		n := len(s.watch)
		s.mu.Unlock()
		if n == 0 {
			select {
			case <-s.kick:
				continue
			case <-s.done:
				return
			}
		}
		timer.Reset(s.poll)
		select {
		case <-timer.C:
			s.pollOnce()
		case <-s.kick:
		case <-s.done:
			timer.Stop()
			return
		}
	}
}

// pollOnce stats every followed path once, through its root (each root is
// opened once a round), and signals the subscribers of those that changed:
// size, modification time, identity, or whether the stat works. The stats run
// without the lock; a slow subscriber costs nothing, since a signal never
// blocks.
func (s *Service) pollOnce() {
	s.mu.Lock()
	paths := make([]string, 0, len(s.watch))
	locs := make([]located, 0, len(s.watch))
	for p, w := range s.watch {
		paths = append(paths, p)
		locs = append(locs, w.loc)
	}
	s.mu.Unlock()
	type result struct {
		fi  os.FileInfo
		err error
	}
	results := make([]result, len(paths))
	opened := map[string]*os.Root{}
	for i, loc := range locs {
		r, ok := opened[loc.dir]
		if !ok {
			var err error
			if r, err = os.OpenRoot(loc.dir); err != nil {
				r = nil
			}
			opened[loc.dir] = r
		}
		if r == nil {
			results[i].err = os.ErrNotExist
			continue
		}
		results[i].fi, results[i].err = rootStat(r, loc.rel)
	}
	for _, r := range opened {
		if r != nil {
			r.Close()
		}
	}
	var wake []*Tail
	s.mu.Lock()
	for i, p := range paths {
		w := s.watch[p]
		if w == nil {
			continue
		}
		fi := results[i].fi
		changed := false
		if results[i].err != nil {
			changed = w.fi != nil
			w.fi, w.size = nil, -1
		} else {
			changed = w.fi == nil || fi.Size() != w.size || !fi.ModTime().Equal(w.mod) || !os.SameFile(fi, w.fi)
			w.fi, w.size, w.mod = fi, fi.Size(), fi.ModTime()
		}
		if changed {
			for t := range w.subs {
				wake = append(wake, t)
			}
		}
	}
	s.mu.Unlock()
	for _, t := range wake {
		t.signal()
	}
}

// errorsIsShort reports a read that raced a shrinking file.
func errorsIsShort(err error) bool { return errors.Is(err, errShort) }
