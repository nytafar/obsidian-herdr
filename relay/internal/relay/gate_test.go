package relay

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

func TestSourceTrustsForwardedForOnlyFromLoopback(t *testing.T) {
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "127.0.0.1:5000"
	if got := source(r); got != "127.0.0.1" {
		t.Fatalf("no header: %q", got)
	}
	r.Header.Set("X-Forwarded-For", "100.64.0.9")
	if got := source(r); got != "100.64.0.9" {
		t.Fatalf("serve's header: %q", got)
	}
	r.Header.Set("X-Forwarded-For", "1.2.3.4, 100.64.0.9")
	if got := source(r); got != "100.64.0.9" {
		t.Fatalf("the last hop counts: %q", got)
	}
	r.RemoteAddr = "100.64.0.20:5000"
	if got := source(r); got != "100.64.0.20" {
		t.Fatalf("not loopback, header ignored: %q", got)
	}
}

func TestOneSourcesFailuresDoNotSlowAnother(t *testing.T) {
	now := time.Unix(1000, 0)
	g := newGate(func() time.Time { return now })
	for range FailBurst + 5 {
		g.fail("attacker")
	}
	if d, _ := g.limiter("attacker").delay(); d == 0 {
		t.Fatal("the failing source is not slowed")
	}
	if d, _ := g.limiter("phone").delay(); d != 0 {
		t.Fatalf("another source waits %v", d)
	}
}

func TestGateCapsPerSourceAndInAll(t *testing.T) {
	g := newGate(time.Now)
	for range MaxPendingPerSource {
		if !g.acquire("a") {
			t.Fatal("refused under the per-source cap")
		}
	}
	if g.acquire("a") {
		t.Fatal("over the per-source cap")
	}
	if !g.acquire("b") {
		t.Fatal("another source refused")
	}
	g.release("a")
	if !g.acquire("a") {
		t.Fatal("a released slot was not reusable")
	}
}

// dialFrom opens a WebSocket that looks like it came through serve from the
// tailnet node at addr.
func (e *env) dialFrom(addr string) (*wsconn.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, e.url, &websocket.DialOptions{
		Subprotocols: []string{wire.Subprotocol},
		HTTPHeader:   http.Header{"X-Forwarded-For": {addr}},
	})
	if err != nil {
		return nil, err
	}
	e.t.Cleanup(func() { ws.CloseNow() }) //nolint:errcheck
	return wsconn.New(context.Background(), ws), nil
}

// The review's live probe: idle sockets that never send message 1 used to
// fill the one global cap and lock out every phone.
func TestIdleSocketsFromOneNodeDoNotLockOutThePhone(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	for i := range MaxPendingPerSource {
		if _, err := e.dialFrom("100.64.0.66"); err != nil {
			t.Fatalf("idle socket %d: %v", i, err)
		}
	}
	if _, err := e.dialFrom("100.64.0.66"); err == nil {
		t.Fatal("the attacker got past its share")
	}
	conn, err := e.dialFrom("100.64.0.7")
	if err != nil {
		t.Fatalf("the phone was locked out: %v", err)
	}
	s, err := client.Open(conn, e.static.Public, d.key, wire.Hello{Device: "Pixel", Client: "gjetr test"})
	if err != nil {
		t.Fatalf("the phone's session: %v", err)
	}
	if err := s.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	if got := readN(t, s, 4); string(got) != "ping" {
		t.Fatalf("echo %q", got)
	}
}
