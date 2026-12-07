package relay

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// keepAlive on its own, with a fake ping and a fake byte count.

type pingRig struct {
	srv     *Server
	mu      sync.Mutex
	answer  bool            // the fake peer answers pings
	waits   []time.Duration // how long each ping was given
	sent    uint64
	recv    uint64
	moving  bool // traffic grows on every look
	stalled atomic.Bool
	dropped chan struct{}
	ended   chan struct{}
	done    chan struct{}
}

func newPingRig(t *testing.T) *pingRig {
	r := &pingRig{
		srv:     &Server{PingEvery: 5 * time.Millisecond, PingWait: 10 * time.Millisecond, PingRate: 1000},
		dropped: make(chan struct{}),
		ended:   make(chan struct{}),
		done:    make(chan struct{}),
	}
	t.Cleanup(func() {
		select {
		case <-r.ended:
		default:
			close(r.ended)
		}
		<-r.done
	})
	return r
}

func (r *pingRig) ping(ctx context.Context) error {
	dl, _ := ctx.Deadline()
	r.mu.Lock()
	r.waits = append(r.waits, time.Until(dl))
	answer := r.answer
	r.mu.Unlock()
	if answer {
		return nil
	}
	<-ctx.Done()
	return ctx.Err()
}

func (r *pingRig) traffic() (uint64, uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.moving {
		r.recv++
	}
	return r.sent, r.recv
}

func (r *pingRig) run() {
	go func() {
		defer close(r.done)
		r.srv.keepAlive(r.ping, r.ended, r.traffic, r.stalled.Load, func() { close(r.dropped) })
	}()
}

func (r *pingRig) set(f func(r *pingRig)) {
	r.mu.Lock()
	f(r)
	r.mu.Unlock()
}

func (r *pingRig) pings() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.waits)
}

func (r *pingRig) isDropped() bool {
	select {
	case <-r.dropped:
		return true
	default:
		return false
	}
}

func TestKeepAliveKeepsASocketThatAnswers(t *testing.T) {
	r := newPingRig(t)
	r.set(func(r *pingRig) { r.answer = true })
	r.run()
	waitFor(t, 2*time.Second, "ten pings", func() bool { return r.pings() >= 10 })
	if r.isDropped() {
		t.Fatal("a socket that answers was dropped")
	}
	close(r.ended)
	<-r.done
}

func TestKeepAliveDropsAQuietSocketThatDoesNotAnswer(t *testing.T) {
	r := newPingRig(t)
	r.run()
	select {
	case <-r.dropped:
	case <-time.After(2 * time.Second):
		t.Fatal("not dropped")
	}
	<-r.done // it returns after the drop
	if n := r.pings(); n != 1 {
		t.Fatalf("%d pings before the drop, want 1", n)
	}
}

func TestKeepAliveWaitsWhileBytesMoveAndWhileTheSessionStalls(t *testing.T) {
	r := newPingRig(t)
	r.set(func(r *pingRig) { r.moving = true })
	r.run()
	waitFor(t, 2*time.Second, "five pings", func() bool { return r.pings() >= 5 })
	if r.isDropped() {
		t.Fatal("dropped while bytes moved")
	}
	// Nothing moves now, but the session stopped reading on purpose.
	r.stalled.Store(true)
	r.set(func(r *pingRig) { r.moving = false })
	n := r.pings()
	waitFor(t, 2*time.Second, "five more pings", func() bool { return r.pings() >= n+5 })
	if r.isDropped() {
		t.Fatal("dropped while stalled")
	}
	r.stalled.Store(false)
	select {
	case <-r.dropped:
	case <-time.After(2 * time.Second):
		t.Fatal("not dropped once quiet and reading")
	}
}

func TestKeepAliveGivesUnconfirmedBytesTimeAtPingRate(t *testing.T) {
	r := newPingRig(t)
	// 50 bytes at 1000 a second: 50 ms on top of PingWait.
	r.set(func(r *pingRig) { r.answer, r.sent = true, 50 })
	r.run()
	waitFor(t, 2*time.Second, "two pings", func() bool { return r.pings() >= 2 })
	r.mu.Lock()
	first, second := r.waits[0], r.waits[1]
	r.mu.Unlock()
	if first < 50*time.Millisecond || first > 60*time.Millisecond {
		t.Fatalf("first wait %v, want PingWait plus 50 ms", first)
	}
	// The answer confirmed those bytes: the next ping gets PingWait alone.
	if second > 10*time.Millisecond {
		t.Fatalf("second wait %v, want at most PingWait", second)
	}
}

func TestKeepAliveCapsTheWait(t *testing.T) {
	r := newPingRig(t)
	r.set(func(r *pingRig) { r.answer, r.sent = true, 1<<40 })
	r.run()
	waitFor(t, 2*time.Second, "a ping", func() bool { return r.pings() >= 1 })
	r.mu.Lock()
	first := r.waits[0]
	r.mu.Unlock()
	if first > maxPingWait || first < maxPingWait-time.Second {
		t.Fatalf("wait %v, want the cap %v", first, maxPingWait)
	}
}
