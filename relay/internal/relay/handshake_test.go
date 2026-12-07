package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// Every refusal path of the handshake, against the running daemon.

func TestSessionReplyCarriesVersionAndDeviceID(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	s := e.open(d)
	if s.Reply.Relay != "1.0.0-test" || s.Reply.DeviceID != d.id {
		t.Fatalf("reply %+v", s.Reply)
	}
}

func TestUnknownKeyGets4001(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	_, err := clientOpen(e, device{key: key})
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("close %d (%v), want 4001", code, err)
	}
	if len(e.hcPIDs()) != 0 {
		t.Fatal("hc started for an unknown key")
	}
}

func TestWrongRelayKeyGets4001(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	other, _ := client.NewDeviceKey()
	_, err := client.Open(e.dial(), other.Public, d.key, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("close %d (%v), want 4001", code, err)
	}
}

func TestWrongPrologueGets4001(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	cfg := wire.IKConfig(true, d.key, e.static.Public)
	cfg.Prologue = []byte("gjetr-relay/0 gjetr-relay.0")
	hs, _ := noise.NewHandshakeState(cfg)
	_, _, _, err := client.Run(e.dial(), hs, wire.Hello{Mode: wire.ModeSession})
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("close %d (%v), want 4001", code, err)
	}
}

func TestGarbageMessage1Gets4001(t *testing.T) {
	e := start(t, hcEcho)
	c := e.dial()
	c.WriteMessage([]byte(strings.Repeat("x", 120)))
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseUnknownDevice {
		t.Fatalf("close %d, want 4001", code)
	}
}

func TestEmptyMessage1Gets4400(t *testing.T) {
	e := start(t, hcEcho)
	c := e.dial()
	c.WriteMessage(nil)
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestTextMessage1Gets4400(t *testing.T) {
	e := start(t, hcEcho)
	c := e.dial()
	c.WS.Write(context.Background(), websocket.MessageText, []byte("hello"))
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestRevokedKeyGets4002(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	if _, err := e.srv.Devices.Revoke(d.id); err != nil {
		t.Fatal(err)
	}
	_, err := clientOpen(e, d)
	if code := websocket.CloseStatus(err); code != wire.CloseRevoked {
		t.Fatalf("close %d (%v), want 4002", code, err)
	}
}

func TestIKWithPairModeGets4400(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	hs, _ := noise.NewHandshakeState(wire.IKConfig(true, d.key, e.static.Public))
	_, _, _, err := client.Run(e.dial(), hs, wire.Hello{Mode: wire.ModePair})
	if code := websocket.CloseStatus(err); code != wire.CloseProtocol {
		t.Fatalf("close %d (%v), want 4400", code, err)
	}
}

func TestIKpsk2WithSessionModeGets4400(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	inv, _, _ := e.srv.Invites.Create("Pixel")
	hs, _ := noise.NewHandshakeState(wire.IKpsk2Config(true, key, e.static.Public, inv.Secret))
	_, _, _, err := client.Run(e.dial(), hs, wire.Hello{Mode: wire.ModeSession, Invite: inv.ID})
	if code := websocket.CloseStatus(err); code != wire.CloseProtocol {
		t.Fatalf("close %d (%v), want 4400", code, err)
	}
	if _, ok := e.srv.Invites.Live(inv.ID); !ok {
		t.Fatal("a refused pairing spent the invite")
	}
}

func TestPayloadThatIsNotJSONGets4400(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	hs, _ := noise.NewHandshakeState(wire.IKConfig(true, d.key, e.static.Public))
	m1, _, _, _ := hs.WriteMessage(nil, []byte("not json"))
	c := e.dial()
	c.WriteMessage(m1)
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
}

func TestPairingStoresTheDeviceAndClosesNormally(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	inv, done, _ := e.srv.Invites.Create("Pixel")
	c := e.dial()
	reply, paired, err := client.Pair(c, e.static.Public, key, inv.Secret, wire.Hello{Device: "phone says", Client: "gjetr 0.8.0"})
	if err != nil {
		t.Fatal(err)
	}
	if reply.Relay != "1.0.0-test" || reply.DeviceID != paired.DeviceID || !paired.Paired {
		t.Fatalf("reply %+v paired %+v", reply, paired)
	}
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseNormal {
		t.Fatalf("close %d, want 1000", code)
	}
	dev, err := e.srv.Devices.Get(paired.DeviceID)
	if err != nil || dev.Name != "Pixel" || dev.PublicKey != wire.EncodeKey(key.Public) {
		t.Fatalf("stored %+v %v", dev, err)
	}
	select {
	case o := <-done:
		if o.Device == nil || o.Device.ID != paired.DeviceID {
			t.Fatalf("waiter got %+v", o)
		}
	case <-time.After(time.Second):
		t.Fatal("waiter not told")
	}
	if len(e.hcPIDs()) != 0 {
		t.Fatal("a pairing connection started hc")
	}
}

func TestSpentInviteGets4003(t *testing.T) {
	e := start(t, hcEcho)
	inv, _, _ := e.srv.Invites.Create("Pixel")
	k1, _ := client.NewDeviceKey()
	if _, _, err := client.Pair(e.dial(), e.static.Public, k1, inv.Secret, wire.Hello{}); err != nil {
		t.Fatal(err)
	}
	k2, _ := client.NewDeviceKey()
	_, _, err := client.Pair(e.dial(), e.static.Public, k2, inv.Secret, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseInvite {
		t.Fatalf("close %d (%v), want 4003", code, err)
	}
}

func TestExpiredInviteGets4003(t *testing.T) {
	e := start(t, hcEcho)
	now := time.Now()
	e.srv.Invites.Now = func() time.Time { return now }
	inv, _, _ := e.srv.Invites.Create("Pixel")
	e.srv.Invites.Now = func() time.Time { return now.Add(10*time.Minute + time.Second) }
	key, _ := client.NewDeviceKey()
	_, _, err := client.Pair(e.dial(), e.static.Public, key, inv.Secret, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseInvite {
		t.Fatalf("close %d (%v), want 4003", code, err)
	}
}

func TestUnknownInviteGets4003(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	secret := make([]byte, 32)
	_, _, err := client.Pair(e.dial(), e.static.Public, key, secret, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseInvite {
		t.Fatalf("close %d (%v), want 4003", code, err)
	}
}

// pairWithWrongSecret sends the invite's id but uses another PSK, then sends
// a confirmation the relay cannot decrypt, as a guesser would.
func pairWithWrongSecret(t *testing.T, e *env, id string) int {
	key, _ := client.NewDeviceKey()
	wrong := make([]byte, 32)
	hs, _ := noise.NewHandshakeState(wire.IKpsk2Config(true, key, e.static.Public, wrong))
	payload, _ := json.Marshal(wire.Hello{Mode: wire.ModePair, Invite: id})
	m1, _, _, _ := hs.WriteMessage(nil, payload)
	c := e.dial()
	c.WriteMessage(m1)
	m2, err := c.ReadMessage()
	if err != nil {
		return int(websocket.CloseStatus(err))
	}
	if _, _, _, err := hs.ReadMessage(nil, m2); err == nil {
		t.Fatal("message 2 decrypted with the wrong PSK")
	}
	c.WriteMessage([]byte(strings.Repeat("g", 40)))
	return closeCode(t, c, 3*time.Second)
}

func TestWrongSecretGets4003AndFiveSpendTheInvite(t *testing.T) {
	e := start(t, hcEcho)
	inv, done, _ := e.srv.Invites.Create("Pixel")
	for i := range 5 {
		if code := pairWithWrongSecret(t, e, inv.ID); code != wire.CloseInvite {
			t.Fatalf("attempt %d: close %d, want 4003", i+1, code)
		}
	}
	select {
	case o := <-done:
		if o.Device != nil {
			t.Fatal("a device paired")
		}
	case <-time.After(time.Second):
		t.Fatal("five failures did not end the invite")
	}
	key, _ := client.NewDeviceKey()
	_, _, err := client.Pair(e.dial(), e.static.Public, key, inv.Secret, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseInvite {
		t.Fatalf("the right secret after five failures: close %d, want 4003", code)
	}
	if list, _ := e.srv.Devices.List(); len(list) != 0 {
		t.Fatalf("devices stored: %+v", list)
	}
}

func TestBadConfirmationContentGets4400(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	inv, _, _ := e.srv.Invites.Create("Pixel")
	hs, _ := noise.NewHandshakeState(wire.IKpsk2Config(true, key, e.static.Public, inv.Secret))
	c := e.dial()
	_, send, _, err := client.Run(c, hs, wire.Hello{Mode: wire.ModePair, Invite: inv.ID})
	if err != nil {
		t.Fatal(err)
	}
	ct, _ := send.Encrypt(nil, nil, []byte(`{"confirm":"yes"}`))
	c.WriteMessage(ct)
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
	if list, _ := e.srv.Devices.List(); len(list) != 0 {
		t.Fatal("device stored without a valid confirmation")
	}
}

func TestNoConfirmationStoresNothing(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) { s.HandshakeTimeout = 300 * time.Millisecond })
	key, _ := client.NewDeviceKey()
	inv, _, _ := e.srv.Invites.Create("Pixel")
	hs, _ := noise.NewHandshakeState(wire.IKpsk2Config(true, key, e.static.Public, inv.Secret))
	c := e.dial()
	if _, _, _, err := client.Run(c, hs, wire.Hello{Mode: wire.ModePair, Invite: inv.ID}); err != nil {
		t.Fatal(err)
	}
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400 (timeout)", code)
	}
	if list, _ := e.srv.Devices.List(); len(list) != 0 {
		t.Fatal("device stored without a confirmation")
	}
	if _, ok := e.srv.Invites.Live(inv.ID); !ok {
		t.Fatal("an unconfirmed pairing spent the invite")
	}
}

func TestPairingAgainKeepsIDAndTakesNewName(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	inv, _, _ := e.srv.Invites.Create("Pixel 2")
	reply, paired, err := client.Pair(e.dial(), e.static.Public, d.key, inv.Secret, wire.Hello{})
	if err != nil {
		t.Fatal(err)
	}
	if reply.DeviceID != d.id || paired.DeviceID != d.id {
		t.Fatalf("id changed: %s %s, was %s", reply.DeviceID, paired.DeviceID, d.id)
	}
	if dev, _ := e.srv.Devices.Get(d.id); dev.Name != "Pixel 2" {
		t.Fatalf("name %q", dev.Name)
	}
	if _, ok := e.srv.Invites.Live(inv.ID); ok {
		t.Fatal("invite not spent")
	}
	if list, _ := e.srv.Devices.List(); len(list) != 1 {
		t.Fatalf("%d devices", len(list))
	}
}

func TestRevokedKeyCannotPairAgain(t *testing.T) {
	e := start(t, hcEcho)
	d := e.pair("Pixel")
	e.srv.Devices.Revoke(d.id)
	inv, _, _ := e.srv.Invites.Create("Pixel")
	_, _, err := client.Pair(e.dial(), e.static.Public, d.key, inv.Secret, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseRevoked {
		t.Fatalf("close %d (%v), want 4002", code, err)
	}
	if _, ok := e.srv.Invites.Live(inv.ID); !ok {
		t.Fatal("a refused pairing spent the invite")
	}
}

func TestHandshakeTimeout(t *testing.T) {
	e := start(t, hcEcho, func(s *Server) { s.HandshakeTimeout = 300 * time.Millisecond })
	c := e.dial()
	began := time.Now()
	if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
	if el := time.Since(began); el < 250*time.Millisecond || el > 2*time.Second {
		t.Fatalf("closed after %v", el)
	}
}

// A session's gate ends with its first transport message: none within the
// handshake timeout is 4400, and hc never starts.
func TestSessionWithoutAFirstMessageNeverStartsHC(t *testing.T) {
	// Pairing comes first and must finish within the limit too: a slow
	// Windows runner, scanning each new devices.json, took over 300 ms.
	e := start(t, hcEcho, func(s *Server) { s.HandshakeTimeout = 2 * time.Second })
	s := e.open(e.pair("Pixel"))
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
	if len(e.hcPIDs()) != 0 {
		t.Fatal("hc started without a transport message")
	}
}

func TestBadFirstTransportMessageGets4400(t *testing.T) {
	e := start(t, hcEcho)
	s := e.open(e.pair("Pixel"))
	ct, _ := s.EncryptRaw(nil)
	s.Conn.WriteMessage(ct)
	if code := closeCode(t, s.Conn, 3*time.Second); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
	if len(e.hcPIDs()) != 0 {
		t.Fatal("hc started for an empty first message")
	}
}

// IK cannot tell a replayed message 1 from a fresh one; the replayer gets
// message 2 but has no keys, so it cannot start hc.
func TestReplayedMessage1StartsNothing(t *testing.T) {
	// Pairing comes first and must finish within the limit too: a slow
	// Windows runner, scanning each new devices.json, took over 300 ms.
	e := start(t, hcEcho, func(s *Server) { s.HandshakeTimeout = 2 * time.Second })
	d := e.pair("Pixel")
	hs, _ := noise.NewHandshakeState(wire.IKConfig(true, d.key, e.static.Public))
	payload, _ := json.Marshal(wire.Hello{Mode: wire.ModeSession})
	m1, _, _, _ := hs.WriteMessage(nil, payload)

	for range 2 {
		c := e.dial()
		c.WriteMessage(m1)
		if _, err := c.ReadMessage(); err != nil {
			t.Fatalf("message 2: %v", err)
		}
		c.WriteMessage(bytes.Repeat([]byte{1}, 40)) // a guess at a transport message
		if code := closeCode(t, c, 3*time.Second); code != wire.CloseProtocol {
			t.Fatalf("close %d, want 4400", code)
		}
	}
	if len(e.hcPIDs()) != 0 {
		t.Fatal("a replayed message 1 started hc")
	}
	if dev, _ := e.srv.Devices.Get(d.id); dev.LastSeen != nil {
		t.Fatal("a replay counted as the device being seen")
	}
}

func TestWrongSubprotocolIsRefusedAtTheUpgrade(t *testing.T) {
	e := start(t, hcEcho)
	for _, offer := range [][]string{nil, {"gjetr-relay.3"}, {"gjetr-relay"}} {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		ws, resp, err := websocket.Dial(ctx, e.url, &websocket.DialOptions{Subprotocols: offer})
		cancel()
		if err == nil {
			ws.CloseNow()
			t.Fatalf("offer %v: upgraded", offer)
		}
		if resp == nil || resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("offer %v: response %v", offer, resp)
		}
	}
	// Offering it among others is fine; the relay picks it.
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, e.url, &websocket.DialOptions{Subprotocols: []string{"other", wire.Subprotocol}})
	if err != nil || ws.Subprotocol() != wire.Subprotocol {
		t.Fatalf("mixed offer: %v", err)
	}
	ws.CloseNow()
}

func TestRoutes(t *testing.T) {
	e := start(t, hcEcho)
	base := "http://" + strings.TrimPrefix(strings.TrimSuffix(e.url, "/"), "ws://")
	resp, err := http.Get(base + "/status")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || strings.TrimSpace(string(body)) != `{"relay":"gjetr-relay","version":"1.0.0-test","protocols":[1,2]}` {
		t.Fatalf("/status %d %s", resp.StatusCode, body)
	}
	for _, p := range []string{"/hc", "/status/x", "/other"} {
		r, err := http.Get(base + p)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != 404 {
			t.Fatalf("%s: %d", p, r.StatusCode)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, _, err := websocket.Dial(ctx, strings.TrimSuffix(e.url, "/")+"/hc", &websocket.DialOptions{Subprotocols: []string{wire.Subprotocol}}); err == nil {
		t.Fatal("upgrade accepted off /")
	}
	r, _ := http.Get(base + "/")
	r.Body.Close()
	if r.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("plain GET /: %d", r.StatusCode)
	}
}

func TestControlPairWaitReportsThePairing(t *testing.T) {
	e := start(t, hcEcho)
	events := make(chan control.Response, 4)
	go control.Stream(e.sock, control.Request{Op: control.OpPair, Name: "Pixel", Wait: true}, func(r control.Response) bool {
		events <- r
		return r.Event == "invite"
	})
	first := <-events
	if first.Event != "invite" || first.InviteID == "" || first.PublicKey != wire.EncodeKey(e.static.Public) {
		t.Fatalf("first %+v", first)
	}
	secret, _ := wire.DecodeKey(first.Secret)
	if wire.InviteID(secret) != first.InviteID {
		t.Fatal("invite id does not match the secret")
	}
	if d := time.Until(first.ExpiresAt); d < 9*time.Minute || d > 10*time.Minute {
		t.Fatalf("expires in %v", d)
	}
	key, _ := client.NewDeviceKey()
	if _, _, err := client.Pair(e.dial(), e.static.Public, key, secret, wire.Hello{}); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-events:
		if r.Event != "paired" || r.Device == nil || r.Device.Name != "Pixel" {
			t.Fatalf("second %+v", r)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no paired event")
	}
}

func TestControlRevokeUnknownDevice(t *testing.T) {
	e := start(t, hcEcho)
	_, err := control.Call(e.sock, control.Request{Op: control.OpRevoke, ID: "d_000000000000"})
	if ce, ok := err.(*control.Error); !ok || ce.Code != "unknown_device" {
		t.Fatalf("err %v", err)
	}
}

func TestControlRefusesBadNames(t *testing.T) {
	e := start(t, hcEcho)
	for _, n := range []string{"", "a\nb", strings.Repeat("x", 65)} {
		if _, err := control.Call(e.sock, control.Request{Op: control.OpPair, Name: n}); err == nil {
			t.Fatalf("name %q accepted", n)
		}
	}
}

func TestSecondDaemonCannotTakeTheControlSocket(t *testing.T) {
	e := start(t, hcEcho)
	if _, err := ListenControl(e.sock); err == nil {
		t.Fatal("second listener took a live control socket")
	}
}

func TestFailedHandshakesSlowNewConnections(t *testing.T) {
	now := time.Unix(1000, 0)
	l := &failLimiter{now: func() time.Time { return now }}
	for range FailBurst - 1 {
		l.fail()
	}
	if d, ok := l.delay(); d != 0 || !ok {
		t.Fatalf("below the burst: %v %v", d, ok)
	}
	l.fail()
	if d, _ := l.delay(); d != time.Second {
		t.Fatalf("first delayed: %v", d)
	}
	if d, _ := l.delay(); d != 2*time.Second {
		t.Fatalf("second delayed (one at a time): %v", d)
	}
	now = now.Add(FailWindow + 3*time.Second)
	if d, _ := l.delay(); d != 0 {
		t.Fatalf("after the window: %v", d)
	}
}

func TestCancelledPairWaitSpendsTheInvite(t *testing.T) {
	e := start(t, hcEcho)
	var first control.Response
	// Returning false hangs up right after the invite, as the desktop's
	// Cancel does by killing `pair --wait`.
	if err := control.Stream(e.sock, control.Request{Op: control.OpPair, Name: "Pixel", Wait: true}, func(r control.Response) bool {
		first = r
		return false
	}); err != nil {
		t.Fatal(err)
	}
	secret, _ := wire.DecodeKey(first.Secret)
	key, _ := client.NewDeviceKey()
	deadline := time.Now().Add(3 * time.Second)
	for {
		_, _, err := client.Pair(e.dial(), e.static.Public, key, secret, wire.Hello{})
		if code := websocket.CloseStatus(err); code == wire.CloseInvite {
			return
		}
		if err == nil || time.Now().After(deadline) {
			t.Fatalf("a cancelled invite still paired or failed otherwise: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestRevokedKeyCannotPairUnderAnotherEncoding(t *testing.T) {
	e := start(t, hcEcho)
	key, _ := client.NewDeviceKey()
	inv, _, _ := e.srv.Invites.Create("Pixel")
	paired, _, err := client.Pair(e.dial(), e.static.Public, key, inv.Secret, wire.Hello{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.srv.Devices.Revoke(paired.DeviceID); err != nil {
		t.Fatal(err)
	}
	// The same X25519 key with bit 255 set: a different byte string that
	// every DH treats as the same key.
	alias := key
	alias.Public = append([]byte(nil), key.Public...)
	alias.Public[31] |= 0x80
	inv2, _, _ := e.srv.Invites.Create("Pixel")
	_, _, err = client.Pair(e.dial(), e.static.Public, alias, inv2.Secret, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("close %d (%v), want 4001", code, err)
	}
	if _, ok := e.srv.Invites.Live(inv2.ID); !ok {
		t.Fatal("the refused alias spent the invite")
	}
	_, err = client.Open(e.dial(), e.static.Public, alias, wire.Hello{})
	if code := websocket.CloseStatus(err); code != wire.CloseUnknownDevice {
		t.Fatalf("session under the alias: close %d (%v), want 4001", code, err)
	}
}
