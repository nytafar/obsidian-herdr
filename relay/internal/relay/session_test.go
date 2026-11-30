package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// The checks from the websocat trial, under encryption (spec section 7).

func TestRequestOf200KiBArrivesIntact(t *testing.T) {
	e := start(t, hcEcho)
	s := e.open(e.pair("Pixel"))
	req := make([]byte, 200*1024)
	rand.Read(req)
	go func() {
		if err := s.Write(req); err != nil {
			t.Error(err)
		}
	}()
	if got := readN(t, s, len(req)); !bytes.Equal(got, req) {
		t.Fatal("echoed bytes differ")
	}
}

func TestReplyOf69KBArrivesIntact(t *testing.T) {
	e := start(t, hcBig)
	s := e.open(e.pair("Pixel"))
	if err := s.Write([]byte("go\n")); err != nil {
		t.Fatal(err)
	}
	want := bigReply()
	if got := readN(t, s, len(want)); !bytes.Equal(got, want) {
		t.Fatal("reply differs")
	}
}

func TestTwoSessionsAtOnce(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	a, b := e.open(d), e.open(d)
	if err := a.Write([]byte("from a")); err != nil {
		t.Fatal(err)
	}
	if err := b.Write([]byte("from b")); err != nil {
		t.Fatal(err)
	}
	if got := readN(t, b, 6); string(got) != "from b" {
		t.Fatalf("b got %q", got)
	}
	if got := readN(t, a, 6); string(got) != "from a" {
		t.Fatalf("a got %q", got)
	}
	if p := e.waitPIDs(2); p[0] == p[1] {
		t.Fatal("both sessions share one hc")
	}
}

func TestClientCloseEndsHCWithinOneSecond(t *testing.T) {
	e := start(t, hcEcho)
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("x"))
	readN(t, s, 1)
	pid := e.waitPIDs(1)[0]
	go s.Conn.(*wsconnConn).WS.Close(websocket.StatusNormalClosure, "")
	e.waitGone(pid, time.Second)
}

func TestClientKilledEndsHCWithinOneSecond(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	c, tcp := e.rawDial()
	s := openOn(t, e, c, d)
	s.Write([]byte("x"))
	readN(t, s, 1)
	pid := e.waitPIDs(1)[0]
	tcp.Close() // no close frame, as when the client is SIGKILLed
	e.waitGone(pid, time.Second)
}

func TestHCKilledClosesWith4010(t *testing.T) {
	e := start(t, hcEcho)
	s := e.live(e.pair("Pixel"))
	pid := e.waitPIDs(1)[0]
	fakehc.Kill(pid)
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseHcExited {
		t.Fatalf("close %d, want 4010", code)
	}
}

func TestHCExitSendsItsLastOutputThen4010(t *testing.T) {
	e := start(t, fakehc.Bye)
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("hi\n"))
	if got := readN(t, s, 3); string(got) != "bye" {
		t.Fatalf("got %q", got)
	}
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseHcExited {
		t.Fatalf("close %d, want 4010", code)
	}
}

func TestHCNotFoundCloses4011(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) {
		s.FindHC = func() (string, error) { return "", errors.New("not found") }
	})
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("hello\n"))
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseHcMissing {
		t.Fatalf("close %d, want 4011", code)
	}
}

func TestHCFailingToStartCloses4011(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) {
		s.FindHC = func() (string, error) { return "/nonexistent/hc", nil }
	})
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("hello\n"))
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseHcMissing {
		t.Fatalf("close %d, want 4011", code)
	}
}

func TestStubbornHCIsKilled(t *testing.T) {
	e := start(t, hcStubborn, func(s *Server) {
		s.TermAfter = 100 * time.Millisecond
		s.KillAfter = 300 * time.Millisecond
	})
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("x"))
	pid := e.waitPIDs(1)[0]
	go s.Conn.(*wsconnConn).WS.CloseNow()
	time.Sleep(200 * time.Millisecond)
	if !alive(pid) {
		t.Fatal("hc ignoring SIGTERM ended before SIGKILL")
	}
	e.waitGone(pid, time.Second)
}

func TestKillTimelineDefaults(t *testing.T) {
	s := &Server{}
	s.init()
	if s.TermAfter != 2*time.Second || s.KillAfter != 5*time.Second || s.HandshakeTimeout != 10*time.Second {
		t.Fatalf("defaults %v %v %v", s.TermAfter, s.KillAfter, s.HandshakeTimeout)
	}
	if s.MaxSessions != 8 || s.MaxPerDev != 4 {
		t.Fatalf("limits %d %d", s.MaxSessions, s.MaxPerDev)
	}
}

func TestStoppingLeavesNothing(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	a, b := e.live(d), e.live(d)
	pids := e.waitPIDs(2)
	codes := make(chan int, 2)
	for _, s := range []interface{ ReadMessage() ([]byte, error) }{a.Conn, b.Conn} {
		go func() { codes <- closeCode(t, s, 10*time.Second) }()
	}
	e.stop()
	for range 2 {
		if c := <-codes; c != wire.CloseShutdown {
			t.Fatalf("close %d, want 4020", c)
		}
	}
	for _, pid := range pids {
		if alive(pid) {
			t.Fatalf("hc %d left after stopping", pid)
		}
	}
	if _, err := control.Call(e.sock, control.Request{Op: control.OpStatus}); !errors.Is(err, control.ErrNotRunning) {
		t.Fatalf("control socket still answers: %v", err)
	}
}

func TestEmptyWebSocketMessageCloses4400(t *testing.T) {
	e := start(t, hcEcho)
	s := e.live(e.pair("Pixel"))
	s.Conn.WriteMessage(nil)
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestEmptyPlaintextCloses4400(t *testing.T) {
	e := start(t, hcEcho)
	s := e.live(e.pair("Pixel"))
	ct, _ := s.EncryptRaw(nil)
	s.Conn.WriteMessage(ct)
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestUndecryptableTransportMessageCloses4400(t *testing.T) {
	e := start(t, hcEcho)
	s := e.live(e.pair("Pixel"))
	s.Conn.WriteMessage(bytes.Repeat([]byte{7}, 40))
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestTextMessageCloses4400(t *testing.T) {
	e := start(t, hcEcho)
	s := e.live(e.pair("Pixel"))
	s.Conn.(*wsconnConn).WS.Write(context.Background(), websocket.MessageText, []byte("hi"))
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestOverlongMessageCloses4400(t *testing.T) {
	e := start(t, hcEcho)
	s := e.live(e.pair("Pixel"))
	s.Conn.WriteMessage(make([]byte, wire.MaxMessage+1))
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestRevokeEndsOnlyThatDevicesSessionsAtOnce(t *testing.T) {
	e := start(t, hcEcho)
	a, b := e.pair("A"), e.pair("B")
	sa1, sa2, sb := e.live(a), e.live(a), e.live(b)
	e.waitPIDs(3)

	began := time.Now()
	res, err := control.Call(e.sock, control.Request{Op: control.OpRevoke, ID: a.id})
	if err != nil {
		t.Fatal(err)
	}
	if res.SessionsEnded != 2 || res.Device == nil || res.Device.RevokedAt == nil {
		t.Fatalf("revoke answer %+v", res)
	}
	for _, s := range []interface{ ReadMessage() ([]byte, error) }{sa1.Conn, sa2.Conn} {
		if code := closeCode(t, s, time.Second); code != wire.CloseRevoked {
			t.Fatalf("close %d, want 4002", code)
		}
	}
	if time.Since(began) > time.Second {
		t.Fatal("revoke took over a second")
	}
	sb.Write([]byte("still here"))
	if got := readN(t, sb, 10); string(got) != "still here" {
		t.Fatalf("b got %q", got)
	}
	// And the revoked key cannot come back.
	_, err = clientOpen(e, a)
	if websocket.CloseStatus(err) != wire.CloseRevoked {
		t.Fatalf("revoked key reopened: %v", err)
	}
}

func TestRevokeWrittenToTheFileEndsSessions(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) { s.RevokeScan = 50 * time.Millisecond })
	a := e.pair("A")
	sa := e.live(a)
	e.waitPIDs(1)
	// As the CLI does when it cannot reach the daemon: edit the file only.
	other := devicesStoreFor(e)
	if _, err := other.Revoke(a.id); err != nil {
		t.Fatal(err)
	}
	if code := closeCode(t, sa.Conn, 2*time.Second); code != wire.CloseRevoked {
		t.Fatalf("close %d, want 4002", code)
	}
}

func TestSessionLimits4029(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) { s.MaxSessions = 3; s.MaxPerDev = 2 })
	a, b := e.pair("A"), e.pair("B")
	e.live(a)
	e.live(a)
	third := e.open(a)
	third.Write([]byte("x"))
	if code := closeCode(t, third.Conn, 3*time.Second); code != wire.CloseTooMany {
		t.Fatalf("per-device limit: close %d, want 4029", code)
	}
	e.live(b)
	c := e.pair("C")
	over := e.open(c)
	over.Write([]byte("x"))
	if code := closeCode(t, over.Conn, 3*time.Second); code != wire.CloseTooMany {
		t.Fatalf("total limit: close %d, want 4029", code)
	}
}

func waitNoSessions(t *testing.T, e *env, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if _, total := e.srv.SessionCounts(); total == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, total := e.srv.SessionCounts()
	t.Fatalf("%d session(s) still held after %v", total, within)
}

// A phone that stops reading leaves the stdout pump blocked in a socket
// write; hc exiting must still end the session and free its slot.
func TestHCExitEndsASessionWhosePeerStoppedReading(t *testing.T) {
	// The background writer outlives hc and holds its stdout, as a
	// grandchild can; it ends on SIGPIPE once the relay closes the pipe.
	e := start(t, fakehc.Grandchild)
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("go\n"))
	pid := e.waitPIDs(1)[0]
	e.waitGone(pid, 5*time.Second)
	waitNoSessions(t, e, 10*time.Second)
}

// hc that stops reading its stdin leaves the input pump blocked in a pipe
// write; the phone going away must still end the session.
func TestPeerGoneEndsASessionWhoseHCStoppedReading(t *testing.T) {
	e := start(t, fakehc.Sleep, func(s *Server) {
		s.TermAfter = 100 * time.Millisecond
		s.KillAfter = 300 * time.Millisecond
	})
	d := e.pair("Pixel")
	c, tcp := e.rawDial()
	s := openOn(t, e, c, d)
	// More than a pipe buffer, so the write to hc's stdin blocks.
	go s.Write(make([]byte, 256*1024)) //nolint:errcheck
	pid := e.waitPIDs(1)[0]
	time.Sleep(300 * time.Millisecond)
	tcp.Close()
	e.waitGone(pid, 2*time.Second)
	waitNoSessions(t, e, 2*time.Second)
}

// Nothing hc started outlives the session for long: the grandchild holding
// hc's stdout ends when the relay closes the pipe (SIGPIPE) on Unix, and
// with the session's job on Windows.
func TestNothingOfASessionOutlivesIt(t *testing.T) {
	e := start(t, fakehc.Grandchild)
	s := e.open(e.pair("Pixel"))
	s.Write([]byte("go\n"))
	pids := e.waitPIDs(2)
	for _, pid := range pids {
		e.waitGone(pid, 8*time.Second)
	}
	// The phone here never reads: the close frame waits behind the blocked
	// write, at most 5 s (as in the test above).
	waitNoSessions(t, e, 10*time.Second)
}
