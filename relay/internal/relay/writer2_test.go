package relay

import (
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// gateLink is a Link whose Send waits for the test: one token a message
// until open is called.
type gateLink struct {
	mu      sync.Mutex
	sent    []string
	tokens  chan struct{}
	entered chan struct{} // a Send is waiting
	open    chan struct{} // closed at the test's end: nothing waits any more
	failing atomic.Bool
}

func newGateLink() *gateLink {
	return &gateLink{tokens: make(chan struct{}, 1024), entered: make(chan struct{}, 1024), open: make(chan struct{})}
}

func (l *gateLink) Send(pt []byte) error {
	select {
	case l.entered <- struct{}{}:
	default:
	}
	select {
	case <-l.tokens:
	case <-l.open:
	}
	if l.failing.Load() {
		return errors.New("link down")
	}
	l.mu.Lock()
	l.sent = append(l.sent, string(pt))
	l.mu.Unlock()
	return nil
}

func (l *gateLink) pass(n int) {
	for range n {
		l.tokens <- struct{}{}
	}
}

func (l *gateLink) got() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.sent)
}

func (*gateLink) Recv() ([]byte, error) { select {} }
func (*gateLink) Close(int, string)     {}
func (*gateLink) Drop()                 {}

type writerEnv struct {
	t     *testing.T
	link  *gateLink
	w     *writer
	ended chan struct{}
	end   sync.Once
	wg    sync.WaitGroup
	fails atomic.Int32
}

func newWriterEnv(t *testing.T) *writerEnv {
	e := &writerEnv{t: t, link: newGateLink(), ended: make(chan struct{})}
	e.w = newWriter(e.link, e.ended, func() {
		e.fails.Add(1)
		e.end.Do(func() { close(e.ended) })
	})
	go e.w.run()
	t.Cleanup(func() {
		e.end.Do(func() { close(e.ended) })
		close(e.link.open)
	})
	return e
}

// offer offers in a goroutine and waits until the writer holds the slot (or
// is writing its first message).
func (e *writerEnv) offer(sl *slot, result *atomic.Int32, msgs ...string) {
	e.t.Helper()
	bs := make([][]byte, len(msgs))
	for i, m := range msgs {
		bs[i] = []byte(m)
	}
	started := make(chan struct{})
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		close(started)
		ok := e.w.offer(sl, bs...)
		if result != nil {
			if ok {
				result.Store(1)
			} else {
				result.Store(2)
			}
		}
	}()
	<-started
	waitFor(e.t, 2*time.Second, "the offer queued", func() bool {
		e.w.mu.Lock()
		defer e.w.mu.Unlock()
		return sl.queued || sl.dead || len(sl.msgs) < len(bs)
	})
}

func (e *writerEnv) entered() {
	e.t.Helper()
	select {
	case <-e.link.entered:
	case <-time.After(2 * time.Second):
		e.t.Fatal("the writer did not start a send")
	}
}

func TestTheWriterServesItsClassesInOrder(t *testing.T) {
	e := newWriterEnv(t)
	bulk, live := newSlot(classBulk), newSlot(classLive)
	pipeA, pipeB := newSlot(classPipe), newSlot(classPipe)

	// The link is busy with a bulk message when everything else arrives.
	e.offer(bulk, nil, "bulk 1", "bulk 2", "bulk 3")
	e.entered()
	e.offer(live, nil, "live 1", "live 2")
	e.offer(pipeA, nil, "a 1", "a 2", "a 3")
	e.offer(pipeB, nil, "b 1", "b 2")
	e.w.put([]byte("urgent 1"))
	e.w.put([]byte("urgent 2"))
	e.link.pass(100)
	e.wg.Wait()
	want := []string{
		"bulk 1", // already in the link's hands
		"urgent 1", "urgent 2",
		"a 1", "b 1", "a 2", "b 2", "a 3", // one pipe's burst waits behind one message of another's
		"live 1", "live 2",
		"bulk 2", "bulk 3",
	}
	if got := e.link.got(); !slices.Equal(got, want) {
		t.Fatalf("sent %q\nwant %q", got, want)
	}
}

// A higher class that keeps arriving goes first every time; the lower one
// moves on whenever there is a gap.
func TestAnUrgentMessagePassesWhatIsAlreadyQueued(t *testing.T) {
	e := newWriterEnv(t)
	bulk := newSlot(classBulk)
	e.offer(bulk, nil, "bulk 1", "bulk 2", "bulk 3")
	e.entered()
	e.w.put([]byte("pong 1"))
	e.link.pass(2) // bulk 1, pong 1
	e.entered()
	e.entered() // bulk 2 is in the link's hands now
	e.w.put([]byte("pong 2"))
	e.link.pass(100)
	e.wg.Wait()
	want := []string{"bulk 1", "pong 1", "bulk 2", "pong 2", "bulk 3"}
	if got := e.link.got(); !slices.Equal(got, want) {
		t.Fatalf("sent %q\nwant %q", got, want)
	}
}

func TestACancelledSlotSendsNothingMore(t *testing.T) {
	e := newWriterEnv(t)
	hold, sl := newSlot(classLive), newSlot(classPipe)
	var res atomic.Int32
	e.offer(hold, nil, "hold")
	e.entered()
	e.offer(sl, &res, "p 1", "p 2")
	e.w.cancel(sl)
	waitFor(t, 2*time.Second, "the cancelled offer returned", func() bool { return res.Load() == 2 })
	if e.w.offer(sl, []byte("p 3")) {
		t.Fatal("an offer on a cancelled slot was taken")
	}
	e.link.pass(100)
	e.wg.Wait()
	if got := e.link.got(); !slices.Equal(got, []string{"hold"}) {
		t.Fatalf("sent %q", got)
	}
	// Cancelling twice, or a slot that never offered, does nothing.
	e.w.cancel(sl)
	e.w.cancel(newSlot(classBulk))
}

// The urgent queue is bounded: a producer waits when it is full, which is
// how a phone that stops reading stops being read.
func TestTheUrgentQueueIsBounded(t *testing.T) {
	e := newWriterEnv(t)
	var done atomic.Int32
	var wg sync.WaitGroup
	for range urgentMax + 50 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if e.w.put([]byte("u")) {
				done.Add(1)
			}
		}()
	}
	e.entered()
	time.Sleep(200 * time.Millisecond)
	// One is in the link's hands and urgentMax wait behind it.
	if n := done.Load(); n != urgentMax+1 {
		t.Fatalf("%d puts returned with the link blocked, want %d", n, urgentMax+1)
	}
	e.link.pass(urgentMax + 50)
	wg.Wait()
	if n := done.Load(); n != urgentMax+50 {
		t.Fatalf("%d puts returned, want %d", n, urgentMax+50)
	}
	waitFor(t, 2*time.Second, "everything sent", func() bool { return len(e.link.got()) == urgentMax+50 })
}

func TestALinkThatFailsEndsTheWriterAndItsOffers(t *testing.T) {
	e := newWriterEnv(t)
	var a, b atomic.Int32
	e.offer(newSlot(classPipe), &a, "one")
	e.entered()
	e.offer(newSlot(classLive), &b, "two")
	e.link.failing.Store(true)
	e.link.pass(1)
	e.wg.Wait()
	if a.Load() != 2 || b.Load() != 2 || e.fails.Load() != 1 {
		t.Fatalf("offers %d %d (want 2: refused), fail called %d times", a.Load(), b.Load(), e.fails.Load())
	}
	// A put after the end does not block for ever.
	for range urgentMax + 2 {
		e.w.put([]byte("late"))
	}
}
