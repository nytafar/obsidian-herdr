package relay

import "sync"

// Link is what a protocol 2 session runs on: send a message, receive a
// message (the relay v2 spec, section 5). The WebSocket with Noise on it is
// one implementation (noiseLink); a pipe pair or another transport can be a
// second without the session changing.
type Link interface {
	// Recv returns the next message's plaintext. A message that breaks
	// the transport's rules is a *handshake.Refusal; any other error means
	// the peer is gone.
	Recv() ([]byte, error)
	// Send sends one plaintext. Only the session's writer calls it.
	Send(pt []byte) error
	// Close ends the link with a close code the peer can read; Drop ends
	// it at once, for a peer that is gone.
	Close(code int, reason string)
	Drop()
}

// The writer's classes (spec section 4.7). A lower class is served only
// when the higher ones have nothing.
const (
	classPipe = 1 // pipe data, round robin
	classLive = 2 // early answers, call results, live tail data
	classBulk = 3 // tail.before, file.read, file.list
)

// urgentMax bounds the class 0 queue (pong, pipe opens and closes, errors).
// A producer waits when it is full, so a phone that stops reading stops
// being read.
const urgentMax = 256

// slot is one producer's place in a class: at most one offer at a time.
// The producer waits in offer until its messages have been sent, so each
// source has one chunk in flight and nothing queues behind it.
type slot struct {
	class  int
	msgs   [][]byte
	queued bool
	dead   bool
	done   chan bool // true: sent; false: cancelled
}

func newSlot(class int) *slot { return &slot{class: class, done: make(chan bool, 1)} }

// writer is the one writer of a socket.
type writer struct {
	link  Link
	ended <-chan struct{}
	fail  func() // the link would not take a message

	mu     sync.Mutex
	urgent [][]byte
	rings  [4][]*slot    // by class; 0 unused
	wake   chan struct{} // something to send
	space  chan struct{} // the urgent queue has room again
}

func newWriter(link Link, ended <-chan struct{}, fail func()) *writer {
	return &writer{link: link, ended: ended, fail: fail, wake: make(chan struct{}, 1), space: make(chan struct{}, 1)}
}

func kick(c chan struct{}) {
	select {
	case c <- struct{}{}:
	default:
	}
}

// put queues a class 0 message. It waits while the queue is full and
// returns false when the session has ended.
func (w *writer) put(pt []byte) bool {
	for {
		w.mu.Lock()
		if len(w.urgent) < urgentMax {
			w.urgent = append(w.urgent, pt)
			room := len(w.urgent) < urgentMax
			w.mu.Unlock()
			kick(w.wake)
			if room {
				kick(w.space) // another producer may be waiting too
			}
			return true
		}
		w.mu.Unlock()
		select {
		case <-w.space:
		case <-w.ended:
			return false
		}
	}
}

// offer hands the slot's next messages to the writer and waits until they
// have gone out, in order, with other producers' messages between them when
// there are several. It returns false when the slot was cancelled or the
// session ended; some of the messages may have been sent by then.
func (w *writer) offer(sl *slot, msgs ...[]byte) bool {
	if len(msgs) == 0 {
		return true
	}
	w.mu.Lock()
	if sl.dead {
		w.mu.Unlock()
		return false
	}
	sl.msgs = msgs
	sl.queued = true
	w.rings[sl.class] = append(w.rings[sl.class], sl)
	w.mu.Unlock()
	kick(w.wake)
	select {
	case ok := <-sl.done:
		return ok
	case <-w.ended:
		return false
	}
}

// cancel drops what the slot still has to send and refuses further offers.
// A message already being written still goes out.
func (w *writer) cancel(sl *slot) {
	w.mu.Lock()
	sl.dead = true
	waiting := len(sl.msgs) > 0
	sl.msgs = nil
	if sl.queued {
		ring := w.rings[sl.class]
		for i, o := range ring {
			if o == sl {
				w.rings[sl.class] = append(ring[:i], ring[i+1:]...)
				break
			}
		}
		sl.queued = false
	}
	w.mu.Unlock()
	if waiting {
		select {
		case sl.done <- false:
		default:
		}
	}
}

// next picks the next message: class 0 first, then the first class with a
// slot waiting, round robin inside it. fin is the slot whose offer this
// message completes.
func (w *writer) next() (pt []byte, fin *slot) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.urgent) > 0 {
		pt = w.urgent[0]
		w.urgent[0] = nil
		w.urgent = w.urgent[1:]
		kick(w.space)
		return pt, nil
	}
	for class := classPipe; class <= classBulk; class++ {
		ring := w.rings[class]
		if len(ring) == 0 {
			continue
		}
		sl := ring[0]
		ring[0] = nil
		ring = ring[1:]
		pt = sl.msgs[0]
		sl.msgs = sl.msgs[1:]
		if len(sl.msgs) > 0 {
			ring = append(ring, sl)
		} else {
			sl.queued = false
			fin = sl
		}
		w.rings[class] = ring
		return pt, fin
	}
	return nil, nil
}

// run writes until the session ends or the link fails.
func (w *writer) run() {
	for {
		pt, fin := w.next()
		if pt == nil {
			select {
			case <-w.wake:
				continue
			case <-w.ended:
				return
			}
		}
		if err := w.link.Send(pt); err != nil {
			w.fail()
			return
		}
		if fin != nil {
			fin.done <- true
		}
		select {
		case <-w.ended:
			return
		default:
		}
	}
}
