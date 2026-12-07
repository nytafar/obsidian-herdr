package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// Protocol 2 (the relay v2 spec): negotiation, the socket and its pipes,
// replacement and pings. Calls, tails and files are in tails2_test.go.

func raw(s string) json.RawMessage { return json.RawMessage(s) }

// waitFor polls until ok holds.
func waitFor(t *testing.T, within time.Duration, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s: not within %v", what, within)
}

func sessions(e *env) int {
	_, total := e.srv.SessionCounts()
	return total
}

// --- negotiation and the handshake ---

func TestProtocol2IsChosenWhenOfferedAndAnOldPhoneGetsProtocol1(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Whatever order the phone lists them in.
	c, proto, err := client.DialOffer(ctx, e.url, nil, wire.Subprotocol, wire.Subprotocol2)
	if err != nil || proto != 2 {
		t.Fatalf("offer of both: protocol %d, %v", proto, err)
	}
	c.WS.CloseNow() //nolint:errcheck
	// A phone that knows only protocol 1 is served as before.
	c, proto, err = client.DialOffer(ctx, e.url, nil, wire.Subprotocol)
	if err != nil || proto != 1 {
		t.Fatalf("offer of protocol 1: protocol %d, %v", proto, err)
	}
	old := openOn(t, e, c, d)
	old.Write([]byte("ping")) //nolint:errcheck
	if got := readN(t, old, 4); string(got) != "ping" {
		t.Fatalf("protocol 1 echo %q", got)
	}
	// The prologue binds the version: a protocol 1 handshake on a protocol
	// 2 socket fails closed, and the other way round.
	_, err = client.Open(e.dial2(), e.static.Public, d.key, wire.Hello{Device: "x"})
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("protocol 1 handshake on a protocol 2 socket: close %d (%v), want 4001", code, err)
	}
	_, err = client.Open2(e.dial(), e.static.Public, d.key, hello2(0, nil))
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("protocol 2 handshake on a protocol 1 socket: close %d (%v), want 4001", code, err)
	}
}

func TestHello2ReplyNamesCapsAndLimits(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	p := e.open2(d, hello2(0, nil))
	r := p.s.Reply
	if r.Relay != "1.0.0-test" || r.DeviceID != d.id {
		t.Fatalf("reply %+v", r)
	}
	caps := slices.Clone(r.Caps)
	slices.Sort(caps)
	if want := []string{wire.CapCall, wire.CapEarly, wire.CapPipes, wire.CapDeflate}; !slices.Equal(caps, want) {
		t.Fatalf("caps %v, want %v (no tail without a reader)", caps, want)
	}
	if r.Early != wire.EarlyOff || r.TS != 0 {
		t.Fatalf("early %q ts %d for a hello without an early block", r.Early, r.TS)
	}
	if r.Limits != (wire.Limits{Pipes: 4, Tails: 8, Chunk: 32 * 1024}) {
		t.Fatalf("limits %+v", r.Limits)
	}
	// With a reader the tail capability is offered.
	e2 := start(t, hcEcho, withTails(newFakeTails()))
	if caps := e2.open2(e2.pair("Pixel"), hello2(0, nil)).s.Reply.Caps; !slices.Contains(caps, wire.CapTail) {
		t.Fatalf("caps %v lack tail", caps)
	}
}

func TestPairingUnderProtocol2(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	inv, _, err := e.srv.Invites.Create("Pixel")
	if err != nil {
		t.Fatal(err)
	}
	c := e.dial2()
	hs, _ := noise.NewHandshakeState(wire.IKpsk2ConfigFor(2, true, key, e.static.Public, inv.Secret))
	_, send, recv, err := client.Run(c, hs, wire.Hello{Device: "Pixel", Mode: wire.ModePair, Invite: wire.InviteID(inv.Secret)})
	if err != nil {
		t.Fatalf("pair handshake: %v", err)
	}
	conf, _ := json.Marshal(wire.Confirm{Confirm: wire.ConfirmValue})
	ct, _ := send.Encrypt(nil, nil, conf)
	c.WriteMessage(ct) //nolint:errcheck
	m, err := c.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	pt, err := recv.Decrypt(nil, nil, m)
	var paired wire.Paired
	if err != nil || json.Unmarshal(pt, &paired) != nil || !paired.Paired {
		t.Fatalf("paired %s, %v", pt, err)
	}
	// The key it paired opens sessions under either protocol.
	d := device{key: key, id: paired.DeviceID}
	e.live2(d)
	e.live(d)
}

// --- pipes ---

func TestTwoPipesAreTwoHCsOnOneSocket(t *testing.T) {
	e := start(t, hcEcho)
	p := e.live2(e.pair("Pixel"))
	if n := len(e.hcPIDs()); n != 0 {
		t.Fatalf("%d hc before any pipe was opened", n)
	}
	p.openPipe(1)
	p.openPipe(2)
	pids := e.waitPIDs(2)
	if pids[0] == pids[1] {
		t.Fatal("two pipes share one hc")
	}
	p.write(1, "one\n")
	p.write(2, "two!\n")
	if got := p.pipe(2, 5); got != "two!\n" {
		t.Fatalf("pipe 2 got %q", got)
	}
	if got := p.pipe(1, 4); got != "one\n" {
		t.Fatalf("pipe 1 got %q", got)
	}
	if n := sessions(e); n != 1 {
		t.Fatalf("%d sessions for one socket", n)
	}
}

func TestPipeOpenAndItsFirstBytesInOneFlight(t *testing.T) {
	e := start(t, hcEcho)
	p := e.open2(e.pair("Pixel"), hello2(0, nil))
	// The socket's first messages: no waiting for pipe.opened.
	p.ctl(h(wire.TPipeOpen, "pipe", 1))
	p.write(1, "hello\n")
	if got := p.pipe(1, 6); got != "hello\n" {
		t.Fatalf("got %q", got)
	}
	p.got(wire.TPipeOpened, byPipe(1))
	p.mu.Lock()
	defer p.mu.Unlock()
	if slices.Index(p.order, wire.TPipeOpened) > slices.Index(p.order, "pipe1") {
		t.Fatalf("data came before pipe.opened: %v", p.order)
	}
}

func TestAPipeCarriesBytesUntouched(t *testing.T) {
	e := start(t, hcEcho)
	p := e.live2(e.pair("Pixel"))
	p.openPipe(3)
	want := make([]byte, 300*1024)
	for i := range want {
		want[i] = byte(i * 7)
	}
	go p.s.PipeWrite(3, want) //nolint:errcheck
	if got := p.pipe(3, len(want)); got != string(want) {
		t.Fatal("300 KiB through a pipe did not come back the same")
	}
}

func TestAFifthPipeIsRefusedAndTheSocketStays(t *testing.T) {
	e := start(t, hcEcho)
	p := e.live2(e.pair("Pixel"))
	for n := 1; n <= 4; n++ {
		p.openPipe(n)
	}
	for _, n := range []int{5, 0, 15} {
		p.ctl(h(wire.TPipeOpen, "pipe", n))
		if m := p.got(wire.TPipeClosed, byPipe(n)); m.Header.Code != wire.CloseTooMany {
			t.Fatalf("pipe %d: code %d, want 4029", n, m.Header.Code)
		}
	}
	// Opening an open pipe again is answered and starts nothing.
	p.openPipe(2)
	// Bytes for a pipe that is not open are dropped.
	p.write(9, "nobody\n")
	p.alive2()
	p.write(4, "still\n")
	if got := p.pipe(4, 6); got != "still\n" {
		t.Fatalf("pipe 4 got %q", got)
	}
	if n := len(e.hcPIDs()); n != 4 {
		t.Fatalf("%d hc for four pipes", n)
	}
}

func TestHCExitClosesItsPipeBehindItsLastOutput(t *testing.T) {
	e := start(t, fakehc.Bye)
	p := e.live2(e.pair("Pixel"))
	p.openPipe(1)
	p.write(1, "x\n")
	if got := p.pipe(1, 3); got != "bye" {
		t.Fatalf("got %q", got)
	}
	m := p.got(wire.TPipeClosed, byPipe(1))
	if m.Header.Code != wire.CloseHcExited {
		t.Fatalf("code %d, want 4010", m.Header.Code)
	}
	p.mu.Lock()
	if slices.Index(p.order, "pipe1") > slices.Index(p.order, wire.TPipeClosed) {
		t.Fatalf("pipe.closed came before hc's last output: %v", p.order)
	}
	p.mu.Unlock()
	// The socket is as it was, and the number can be opened again.
	p.alive2()
	p.openPipe(1)
	e.waitPIDs(2)
	if n := sessions(e); n != 1 {
		t.Fatalf("%d sessions", n)
	}
}

func TestHCMissingRefusesThePipeWith4011(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) {
		s.FindHC = func() (string, error) { return "", os.ErrNotExist }
	})
	p := e.live2(e.pair("Pixel"))
	p.ctl(h(wire.TPipeOpen, "pipe", 1))
	if m := p.got(wire.TPipeClosed, byPipe(1)); m.Header.Code != wire.CloseHcMissing {
		t.Fatalf("code %d, want 4011", m.Header.Code)
	}
	p.alive2()
}

func TestPipeCloseStopsItsHCWithinASecond(t *testing.T) {
	e := start(t, hcEcho)
	p := e.live2(e.pair("Pixel"))
	p.openPipe(1)
	p.openPipe(2)
	pids := e.waitPIDs(2)
	p.write(1, "a\n")
	p.pipe(1, 2)
	p.ctl(h(wire.TPipeClose, "pipe", 1))
	if m := p.got(wire.TPipeClosed, byPipe(1)); m.Header.Code != wire.CloseNormal {
		t.Fatalf("code %d, want 1000", m.Header.Code)
	}
	waitFor(t, time.Second, "one hc gone", func() bool { return alive(pids[0]) != alive(pids[1]) })
	// Closing a pipe that is not open is answered the same way.
	p.ctl(h(wire.TPipeClose, "pipe", 3))
	if m := p.got(wire.TPipeClosed, byPipe(3)); m.Header.Code != wire.CloseNormal {
		t.Fatalf("code %d, want 1000", m.Header.Code)
	}
	p.write(1, "late\n") // dropped
	p.write(2, "b\n")
	if got := p.pipe(2, 2); got != "b\n" {
		t.Fatalf("pipe 2 got %q", got)
	}
}

func TestTheSocketsEndStopsEveryPipe(t *testing.T) {
	e := start(t, hcEcho)
	p := e.live2(e.pair("Pixel"))
	p.openPipe(1)
	p.openPipe(2)
	pids := e.waitPIDs(2)
	p.ws.WS.CloseNow() //nolint:errcheck
	for _, pid := range pids {
		e.waitGone(pid, time.Second)
	}
	waitNoSessions(t, e, time.Second)
}

// One pipe's flood shares the socket with another pipe's keys: round robin,
// a chunk at a time.
func TestAFloodingPipeDoesNotStarveAnother(t *testing.T) {
	var n atomic.Int32
	var flood atomic.Value
	e := start(t, hcEcho, func(s *Server) {
		echo := s.FindHC
		s.FindHC = func() (string, error) {
			if n.Add(1) == 1 {
				return flood.Load().(string), nil
			}
			return echo()
		}
	})
	dir := filepath.Join(e.dir, "flood")
	os.Mkdir(dir, 0o700) //nolint:errcheck
	flood.Store(fakehc.Install(t, dir, fakehc.Conf{Mode: "zeros", PIDs: e.pids}))
	p := e.live2(e.pair("Pixel"))
	p.lean.Store(true)
	p.openPipe(1) // 200 MB of zeros, at once
	p.openPipe(2)
	pids := e.waitPIDs(2)
	p.pipe(1, 64*1024)
	for range 20 {
		p.write(2, "key\n")
		if got := p.pipe(2, 4); got != "key\n" {
			t.Fatalf("pipe 2 got %q", got)
		}
	}
	p.mu.Lock()
	seen := p.seen[1]
	p.mu.Unlock()
	if seen >= 200_000_000 {
		t.Fatal("the flood had ended before the keys were echoed: the test proved nothing")
	}
	// Closing the flooding pipe drops what it still had to say.
	p.ctl(h(wire.TPipeClose, "pipe", 1))
	p.got(wire.TPipeClosed, byPipe(1))
	// Windows has no SIGTERM: an hc that never reads its stdin ends at KillAfter (5 s), after drainWait.
	gone := 3 * time.Second
	if runtime.GOOS == "windows" {
		gone = 9 * time.Second
	}
	waitFor(t, gone, "the flooding hc gone", func() bool { return alive(pids[0]) != alive(pids[1]) })
	p.alive2()
}

// An hc that stops reading holds the socket's reader for PipeStall at most;
// then its pipe is closed and the others go on.
func TestAStuckPipeIsClosedAndTheOthersGoOn(t *testing.T) {
	var n atomic.Int32
	var sleepy atomic.Value
	e := start(t, hcEcho, func(s *Server) {
		echo := s.FindHC
		s.FindHC = func() (string, error) {
			if n.Add(1) == 1 {
				return sleepy.Load().(string), nil
			}
			return echo()
		}
		s.PipeStall = 200 * time.Millisecond
		s.TermAfter = 100 * time.Millisecond
		s.KillAfter = 300 * time.Millisecond
	})
	dir := filepath.Join(e.dir, "sleepy")
	os.Mkdir(dir, 0o700) //nolint:errcheck
	sleepy.Store(fakehc.Install(t, dir, fakehc.Conf{Mode: fakehc.Sleep, PIDs: e.pids}))
	p := e.live2(e.pair("Pixel"))
	p.openPipe(1) // never reads its stdin
	p.openPipe(2)
	pids := e.waitPIDs(2)
	// A pipe buffer, the queue of 64 messages, and more.
	chunk := bytes.Repeat([]byte("x"), 60_000)
	go func() {
		for range 80 {
			if p.s.PipeWrite(1, chunk) != nil {
				return
			}
		}
	}()
	m := p.got(wire.TPipeClosed, byPipe(1))
	if m.Header.Code != wire.CloseHcExited {
		t.Fatalf("code %d (%s), want 4010", m.Header.Code, m.Header.Reason)
	}
	// The write above may still be running; the client's writes are
	// serialized, so pipe 2's bytes follow it.
	p.write(2, "still\n")
	if got := p.pipe(2, 6); got != "still\n" {
		t.Fatalf("pipe 2 got %q", got)
	}
	waitFor(t, 3*time.Second, "the stuck hc gone", func() bool { return alive(pids[0]) != alive(pids[1]) })
	if n := sessions(e); n != 1 {
		t.Fatalf("%d sessions", n)
	}
}

// --- one socket per device ---

func TestANewSocketReplacesTheDevicesOldOne(t *testing.T) {
	e := start(t, hcEcho)
	d, other := e.pair("Pixel"), e.pair("Tablet")
	old1 := e.live(d) // a protocol 1 session of the same device is left alone
	a := e.live2(d)
	a.openPipe(1)
	b := e.live2(other)
	pids := e.waitPIDs(2)

	// The second socket is not a session until it has sent a message.
	c := e.open2(d, hello2(0, nil))
	time.Sleep(100 * time.Millisecond)
	a.alive2()
	c.ping()
	if code := a.code(); code != wire.CloseReplaced {
		t.Fatalf("the old socket closed with %d, want 4030", code)
	}
	e.waitGone(pids[1], time.Second)
	counts, total := e.srv.SessionCounts()
	if total != 3 || counts[d.id] != 2 || counts[other.id] != 1 {
		t.Fatalf("sessions %v", counts)
	}
	c.openPipe(1)
	c.write(1, "new\n")
	if got := c.pipe(1, 4); got != "new\n" {
		t.Fatalf("the new socket got %q", got)
	}
	b.alive2()
	old1.Write([]byte("old")) //nolint:errcheck
	if got := readN(t, old1, 3); string(got) != "old" {
		t.Fatalf("protocol 1 session got %q", got)
	}
}

func TestProtocol2SocketsCountTowardsMaxSessions(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) { s.MaxSessions = 2 })
	a, b, c := e.pair("A"), e.pair("B"), e.pair("C")
	e.live(a)
	pb := e.live2(b)
	pc := e.open2(c, hello2(0, nil))
	pc.ctl(h(wire.TPing))
	if code := pc.code(); code != wire.CloseTooMany {
		t.Fatalf("third session closed with %d, want 4029", code)
	}
	// A replacement is not one more.
	pb2 := e.live2(b)
	if code := pb.code(); code != wire.CloseReplaced {
		t.Fatalf("close %d, want 4030", code)
	}
	pb2.alive2()
	// And protocol 1 is refused by the same count.
	third := e.open(c)
	third.Write([]byte("x")) //nolint:errcheck
	if code := closeCode(t, third.Conn, 3*time.Second); code != wire.CloseTooMany {
		t.Fatalf("protocol 1 over the limit: close %d, want 4029", code)
	}
}

// --- replay ---

// IK cannot tell a replayed message 1 from a fresh one. Under protocol 2
// message 1 may carry reads, so the relay runs them once per ts; a replay
// gets message 2 and nothing else, and has no keys to go further.
func TestAReplayedMessage1RunsNothing(t *testing.T) {
	core := &fakeCore{}
	tl := newFakeTails()
	tl.add("/t/a.jsonl", "one\n")
	e := start(t, hcEcho, withCore(core), withTails(tl), func(s *Server) { s.HandshakeTimeout = 2 * time.Second })
	d := e.pair("Pixel")
	early := &wire.Early{
		Calls: []wire.Call{{ID: raw(`"l"`), Method: "terminal.list"}},
		Tails: []wire.TailOpen{{ID: raw(`1`), Path: "/t/a.jsonl"}},
	}
	p := e.open2(d, hello2(5, early))
	if p.s.Reply.Early != wire.EarlyOK {
		t.Fatalf("early %q, want ok", p.s.Reply.Early)
	}
	p.got(wire.TCallResult, byID(`"l"`))
	p.got(wire.TTailData, byID(`1`))
	p.ping()
	p.openPipe(1)
	pid := e.waitPIDs(1)[0]

	for range 2 {
		c := e.dial2()
		c.WriteMessage(p.s.M1) //nolint:errcheck
		if _, err := c.ReadMessage(); err != nil {
			t.Fatalf("message 2: %v", err)
		}
		c.WriteMessage(bytes.Repeat([]byte{1}, 40)) //nolint:errcheck // a guess at a transport message
		if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
			t.Fatalf("close %d, want 4400", code)
		}
	}
	if n := core.calls.Load(); n != 1 {
		t.Fatalf("%d core calls: a replay ran its early block", n)
	}
	if n := len(tl.opened()); n != 1 {
		t.Fatalf("%d tails opened: a replay ran its early block", n)
	}
	if n := len(e.hcPIDs()); n != 1 || !alive(pid) {
		t.Fatalf("hc processes %v: a replay started or stopped one", e.hcPIDs())
	}
	// The live socket was not replaced.
	p.alive2()
	if n := sessions(e); n != 1 {
		t.Fatalf("%d sessions", n)
	}

	// The same ts from the real phone: the handshake stands, nothing runs,
	// and the reply says where the counter is.
	q := e.open2(d, hello2(5, early))
	if r := q.s.Reply; r.Early != wire.EarlyStale || r.TS != 5 {
		t.Fatalf("same ts: early %q ts %d, want stale 5", r.Early, r.TS)
	}
	q2 := e.open2(d, hello2(4, early))
	if r := q2.s.Reply; r.Early != wire.EarlyStale || r.TS != 5 {
		t.Fatalf("older ts: early %q ts %d, want stale 5", r.Early, r.TS)
	}
	r := e.open2(d, hello2(6, early))
	if r.s.Reply.Early != wire.EarlyOK {
		t.Fatalf("greater ts: early %q, want ok", r.s.Reply.Early)
	}
	r.got(wire.TCallResult, byID(`"l"`))
	if n := core.calls.Load(); n != 2 {
		t.Fatalf("%d core calls after one more accepted hello, want 2", n)
	}
	q.none(wire.TCallResult)
	q2.none(wire.TTailData)
	// The counter is the device's, kept in devices.json.
	if err := e.srv.Devices.Flush(); err != nil {
		t.Fatal(err)
	}
	if dev, _ := devicesStoreFor(e).Get(d.id); dev.LastTS != 6 {
		t.Fatalf("stored counter %d, want 6", dev.LastTS)
	}
}

// --- pings ---

func TestASilentSocketIsReapedAndAReadingOneIsNot(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) {
		s.PingEvery = 50 * time.Millisecond
		s.PingWait = 250 * time.Millisecond
	})
	d1, d2, d3, d4 := e.pair("A"), e.pair("B"), e.pair("C"), e.pair("D")

	// Phones that read: one of each protocol.
	reading2 := e.live2(d3)
	reading2.openPipe(1)
	reading1 := e.live(d4)
	go func() {
		for {
			if _, err := reading1.Read(); err != nil {
				return
			}
		}
	}()
	e.waitPIDs(2)

	// Phones that froze with a socket open: nothing reads, so no pong.
	silent2, _ := e.handshake2(d1, hello2(0, nil))
	silent2.Control(h(wire.TPipeOpen, "pipe", 1)) //nolint:errcheck
	silent1 := e.open(d2)
	silent1.Write([]byte("x")) //nolint:errcheck
	pids := e.waitPIDs(4)

	waitFor(t, 3*time.Second, "the silent sockets reaped", func() bool {
		counts, _ := e.srv.SessionCounts()
		return counts[d1.id] == 0 && counts[d2.id] == 0
	})
	e.waitGone(pids[2], 2*time.Second)
	e.waitGone(pids[3], 2*time.Second)
	time.Sleep(400 * time.Millisecond) // several rounds of pings
	if counts, total := e.srv.SessionCounts(); total != 2 || counts[d3.id] != 1 || counts[d4.id] != 1 {
		t.Fatalf("sessions %v: a reading phone was dropped", counts)
	}
	reading2.write(1, "ok\n")
	if got := reading2.pipe(1, 3); got != "ok\n" {
		t.Fatalf("got %q", got)
	}
}

// --- what the relay refuses ---

func TestMalformedMessagesEndTheSocketWith4400(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	control := func(header any) []byte {
		msgs, err := wire.EncodeControl(header, nil, false)
		if err != nil {
			t.Fatal(err)
		}
		return msgs[0]
	}
	cases := map[string][]byte{
		"an unknown type byte":        {0x05, 1, 2, 3},
		"pipe 0":                      {0x10, 'x'},
		"a type byte past the pipes":  {0x20, 'x'},
		"a control that is too short": {0x00, 0},
		"a header that is not JSON":   {0x00, 0, 5, 0, '{', '"', 't', '"', '}'},
		"a header longer than it is":  {0x00, 0, 200, 0, '{', '}'},
		"a header without a name":     control(map[string]any{"id": 1}),
		"an id that is an object":     control(map[string]any{"t": "call", "id": map[string]any{"a": 1}}),
		"an id of 65 bytes":           control(h(wire.TCall, "id", string(bytes.Repeat([]byte("a"), 63)))),
		"a call without an id":        control(h(wire.TCall, "method", "terminal.list")),
		"a tail.open without an id":   control(h(wire.TTailOpen, "path", "/t/a.jsonl")),
		"a file.read without a rid":   control(h(wire.TFileRead, "path", "/t/a.jsonl")),
	}
	for name, pt := range cases {
		// As the socket's first message, and as a later one.
		first := e.open2(d, hello2(0, nil))
		if err := first.s.SendRaw(pt); err != nil {
			t.Fatal(err)
		}
		if code := first.code(); code != wire.CloseProtocol {
			t.Errorf("%s first: close %d, want 4400", name, code)
		}
		later := e.live2(d)
		later.openPipe(1)
		if err := later.s.SendRaw(pt); err != nil {
			t.Fatal(err)
		}
		if code := later.code(); code != wire.CloseProtocol {
			t.Errorf("%s later: close %d, want 4400", name, code)
		}
	}
	waitNoSessions(t, e, 2*time.Second)
	for _, pid := range e.hcPIDs() {
		e.waitGone(pid, 2*time.Second)
	}
}

func TestWhatTheRelayDoesNotKnowIsAnsweredUnsupported(t *testing.T) {
	e := start(t, hcEcho)
	p := e.live2(e.pair("Pixel"))
	// A message from a later version.
	p.ctl(h("tail.rewind", "id", 3))
	if m := p.got(wire.TUnsupported, nil); m.Header.Of != "tail.rewind" || string(m.Header.ID) != "3" {
		t.Fatalf("unsupported %s", m.RawHeader)
	}
	// A flag: the phone sends no bodies in this version.
	msgs, _ := wire.EncodeControl(h(wire.TPing, "n", 1), nil, false)
	msgs[0][1] = wire.FlagDeflate
	p.s.SendRaw(msgs[0]) //nolint:errcheck
	if m := p.got(wire.TUnsupported, nil); m.Header.Of != wire.TPing {
		t.Fatalf("unsupported %s", m.RawHeader)
	}
	msgs, _ = wire.EncodeControl(h(wire.TFileList, "rid", "r1", "dir", "/t"), []byte("a body"), false)
	p.s.SendRaw(msgs[0]) //nolint:errcheck
	if m := p.got(wire.TUnsupported, nil); m.Header.Of != wire.TFileList || string(m.Header.RID) != `"r1"` {
		t.Fatalf("unsupported %s", m.RawHeader)
	}
	// Tails and files on a relay that has no reader.
	p.ctl(h(wire.TTailOpen, "id", 1, "path", "/t/a.jsonl"))
	if m := p.got(wire.TUnsupported, nil); m.Header.Of != wire.TTailOpen || string(m.Header.ID) != "1" {
		t.Fatalf("unsupported %s", m.RawHeader)
	}
	p.ctl(h(wire.TFileRead, "rid", 2, "path", "/t/a.jsonl", "len", 10))
	if m := p.got(wire.TUnsupported, nil); m.Header.Of != wire.TFileRead || string(m.Header.RID) != "2" {
		t.Fatalf("unsupported %s", m.RawHeader)
	}
	p.alive2()
}

// --- revoke and shutdown ---

func TestRevokeEndsAProtocol2SocketAtOnce(t *testing.T) {
	e := start(t, hcEcho)
	a, b := e.pair("A"), e.pair("B")
	pa, pb := e.live2(a), e.live2(b)
	pa.openPipe(1)
	pa.openPipe(2)
	pids := e.waitPIDs(2)
	res, err := control.Call(e.sock, control.Request{Op: control.OpRevoke, ID: a.id})
	if err != nil || res.SessionsEnded != 1 {
		t.Fatalf("revoke: %+v, %v", res, err)
	}
	if code := pa.code(); code != wire.CloseRevoked {
		t.Fatalf("close %d, want 4002", code)
	}
	for _, pid := range pids {
		e.waitGone(pid, time.Second)
	}
	pb.alive2()
	_, err = client.Open2(e.dial2(), e.static.Public, a.key, hello2(0, nil))
	if websocket.CloseStatus(err) != wire.CloseRevoked {
		t.Fatalf("revoked key reopened: %v", err)
	}
}

func TestShutdownClosesProtocol2SocketsWith4020AndLeavesNothing(t *testing.T) {
	core := &fakeCore{}
	e := start(t, hcEcho, withCore(core))
	p := e.live2(e.pair("Pixel"))
	p.openPipe(1)
	p.openPipe(2)
	p.ctl(h(wire.TCall, "id", 1, "method", "server.status"))
	p.got(wire.TCallResult, byID("1"))
	pids := e.waitPIDs(2)
	e.stop()
	if code := p.code(); code != wire.CloseShutdown {
		t.Fatalf("close %d, want 4020", code)
	}
	for _, pid := range pids {
		if alive(pid) {
			t.Fatalf("hc %d outlived the relay", pid)
		}
	}
}
