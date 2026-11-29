package relay

import (
	"context"
	"sync"
	"time"
)

// Failed handshakes slow their own source down (gate.go): after FailBurst
// failures within FailWindow, each new connection from that source waits
// FailDelay, one at a time.
const (
	FailBurst  = 20
	FailWindow = time.Minute
	FailDelay  = time.Second
	// maxQueue bounds how far ahead slots are handed out; beyond it new
	// connections are turned away instead of queued.
	maxQueue = 30 * time.Second
)

type failLimiter struct {
	mu    sync.Mutex
	times []time.Time
	next  time.Time
	now   func() time.Time
}

func (l *failLimiter) clock() time.Time {
	if l.now == nil {
		return time.Now()
	}
	return l.now()
}

// prune drops failures older than the window. Caller holds l.mu.
func (l *failLimiter) prune(now time.Time) {
	i := 0
	for i < len(l.times) && now.Sub(l.times[i]) >= FailWindow {
		i++
	}
	l.times = l.times[i:]
}

func (l *failLimiter) fail() {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.clock()
	l.prune(now)
	l.times = append(l.times, now)
}

// delay returns how long a new connection must wait now, and books its slot.
// ok is false when the queue is too long.
func (l *failLimiter) delay() (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.clock()
	l.prune(now)
	if len(l.times) < FailBurst {
		return 0, true
	}
	slot := now
	if l.next.After(slot) {
		slot = l.next
	}
	slot = slot.Add(FailDelay)
	if slot.Sub(now) > maxQueue {
		return 0, false
	}
	l.next = slot
	return slot.Sub(now), true
}

// wait blocks for the connection's slot. It returns false if the connection
// should be turned away (queue too long, or ctx ended).
func (l *failLimiter) wait(ctx context.Context) bool {
	d, ok := l.delay()
	if !ok {
		return false
	}
	if d == 0 {
		return true
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}
