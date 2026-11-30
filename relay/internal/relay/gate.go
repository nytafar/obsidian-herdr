package relay

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Handshakes in flight are capped per source and in all, and failed
// handshakes slow down only the source that failed (security review,
// 2026-11-29). With one global cap, sixteen idle sockets from anyone who
// could reach the relay locked out every phone, and an attacker's cheap
// failures made the phone wait.
const (
	// MaxPending caps handshakes in flight from all sources together.
	MaxPending = 64
	// MaxPendingPerSource caps them per source. A phone needs one per
	// connection: the list, each terminal tab, and a pairing.
	MaxPendingPerSource = 8
	// maxTrackedSources bounds the failure book; the oldest are dropped.
	maxTrackedSources = 1024
)

// source names where a connection comes from. Behind `tailscale serve`
// every connection arrives from loopback, and serve sets X-Forwarded-For to
// the tailnet node's address, replacing whatever the client sent (checked in
// tailscale v1.104.2, ipn/ipnlocal/serve.go, addProxyForwardedHeaders). A
// direct connection to the loopback listener could forge the header, but it
// comes from this host already.
func source(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	if ip != nil && ip.IsLoopback() {
		if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" {
			parts := strings.Split(fwd, ",")
			if last := strings.TrimSpace(parts[len(parts)-1]); last != "" {
				return last
			}
		}
	}
	return host
}

// gate holds the handshake slots and the failure limiters, per source.
type gate struct {
	mu      sync.Mutex
	total   int
	pending map[string]int
	fails   map[string]*failLimiter
	now     func() time.Time
}

func newGate(now func() time.Time) *gate {
	return &gate{pending: map[string]int{}, fails: map[string]*failLimiter{}, now: now}
}

// acquire takes a handshake slot for src; false when its share or the whole
// is in use.
func (g *gate) acquire(src string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.total >= MaxPending || g.pending[src] >= MaxPendingPerSource {
		return false
	}
	g.total++
	g.pending[src]++
	return true
}

func (g *gate) release(src string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.total--
	if g.pending[src] <= 1 {
		delete(g.pending, src)
	} else {
		g.pending[src]--
	}
}

// limiter returns src's failure limiter, made on first use.
func (g *gate) limiter(src string) *failLimiter {
	g.mu.Lock()
	defer g.mu.Unlock()
	l, ok := g.fails[src]
	if !ok {
		if len(g.fails) >= maxTrackedSources {
			g.forget()
		}
		l = &failLimiter{now: g.now}
		g.fails[src] = l
	}
	return l
}

// forget drops limiters with no failure in the window, or, if every one is
// busy, an arbitrary one. Caller holds g.mu.
func (g *gate) forget() {
	for src, l := range g.fails {
		if l.idle() {
			delete(g.fails, src)
		}
	}
	for src := range g.fails {
		if len(g.fails) < maxTrackedSources {
			break
		}
		delete(g.fails, src)
	}
}

func (g *gate) fail(src string) { g.limiter(src).fail() }

func (g *gate) wait(ctx context.Context, src string) bool { return g.limiter(src).wait(ctx) }

// idle reports whether the limiter holds no failure within the window and
// no booked slot.
func (l *failLimiter) idle() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.clock()
	l.prune(now)
	return len(l.times) == 0 && !l.next.After(now)
}
