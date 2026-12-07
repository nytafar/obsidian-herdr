// Package handshake runs the relay's side of the Noise handshake (spec
// sections 1 and 8). It decides who may open a session and who may pair;
// every path that is not a clean success returns a Refusal with its close
// code, and nothing is stored or started before the checks pass.
//
// Message 1 is read as Noise_IK first. If that does not decrypt, the same
// bytes are read as Noise_IKpsk2 with no PSK yet: the PSK is first used in
// message 2, so message 1 reads the same with any PSK. Neither: 4001.
package handshake

import (
	"encoding/json"
	"errors"
	"fmt"

	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/invites"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// Conn carries whole WebSocket messages. ReadMessage returns ErrNotBinary for
// a text message; any other error means the connection is gone.
type Conn interface {
	ReadMessage() ([]byte, error)
	WriteMessage([]byte) error
}

// ErrNotBinary is returned by Conn.ReadMessage for a text message.
var ErrNotBinary = errors.New("text message")

// Refusal ends the handshake with a close code. Reason is for logs only and
// never holds anything the peer sent.
type Refusal struct {
	Code   int
	Reason string
}

func (r *Refusal) Error() string { return fmt.Sprintf("refused %d: %s", r.Code, r.Reason) }

func refuse(code int, reason string) error { return &Refusal{Code: code, Reason: reason} }

// Result is a completed handshake.
type Result struct {
	Mode   string // wire.ModeSession or wire.ModePair
	Device devices.Device
	// Recv decrypts what the phone sends; Send encrypts what the relay
	// sends. Set for sessions only: a pairing is over when Run returns.
	Recv, Send *noise.CipherState
	// Hello and Reply are message 1's and message 2's payloads of a
	// protocol 2 session.
	Hello wire.Hello2
	Reply wire.Reply2
}

// Responder holds what the relay's side needs.
type Responder struct {
	Static  noise.DHKey
	Devices *devices.Store
	Invites *invites.Book
	Version string
	// Proto is the wire protocol the socket chose: 2, or 1 (also when
	// zero). It picks the prologue, and for a session the payloads.
	Proto int
	// Session2 is called under protocol 2 for a device that may open a
	// session, before message 2 is written. It returns the rest of message
	// 2's payload (Relay and DeviceID are filled in here), and is where the
	// hello's ts is checked. Required when Proto is 2.
	Session2 func(dev devices.Device, hello wire.Hello2) wire.Reply2
}

func (r *Responder) proto() int {
	if r.Proto == 2 {
		return 2
	}
	return 1
}

// Run reads message 1 and finishes the handshake. The error is a *Refusal,
// or the connection's own error when the peer went away.
func (r *Responder) Run(c Conn) (*Result, error) {
	m1, err := readBinary(c)
	if err != nil {
		return nil, err
	}

	ik, err := noise.NewHandshakeState(wire.IKConfigFor(r.proto(), false, r.Static, nil))
	if err != nil {
		return nil, refuse(wire.CloseInternal, "noise state")
	}
	if payload, _, _, err := ik.ReadMessage(nil, m1); err == nil {
		return r.session(c, ik, payload)
	}

	psk, err := noise.NewHandshakeState(wire.IKpsk2ConfigFor(r.proto(), false, r.Static, nil, nil))
	if err != nil {
		return nil, refuse(wire.CloseInternal, "noise state")
	}
	if payload, _, _, err := psk.ReadMessage(nil, m1); err == nil {
		return r.pair(c, psk, payload)
	}
	return nil, refuse(wire.CloseUnknownDevice, "message 1 does not decrypt")
}

func readBinary(c Conn) ([]byte, error) {
	m, err := c.ReadMessage()
	if errors.Is(err, ErrNotBinary) {
		return nil, refuse(wire.CloseProtocol, "text message")
	}
	if err != nil {
		return nil, err
	}
	if len(m) == 0 {
		return nil, refuse(wire.CloseProtocol, "empty message")
	}
	if len(m) > wire.MaxMessage {
		return nil, refuse(wire.CloseProtocol, "message too long")
	}
	return m, nil
}

func parseHello(payload []byte) (wire.Hello, error) {
	var h wire.Hello
	if err := json.Unmarshal(payload, &h); err != nil {
		return h, refuse(wire.CloseProtocol, "message 1 payload is not JSON")
	}
	return h, nil
}

func (r *Responder) session(c Conn, hs *noise.HandshakeState, payload []byte) (*Result, error) {
	if r.proto() == 2 {
		return r.session2(c, hs, payload)
	}
	hello, err := parseHello(payload)
	if err != nil {
		return nil, err
	}
	if hello.Mode != wire.ModeSession {
		return nil, refuse(wire.CloseProtocol, "IK with a mode other than session")
	}
	if !wire.CanonicalKey(hs.PeerStatic()) {
		return nil, refuse(wire.CloseUnknownDevice, "non-canonical device key")
	}
	dev, err := r.Devices.Authorize(hs.PeerStatic())
	switch {
	case errors.Is(err, devices.ErrUnknown):
		return nil, refuse(wire.CloseUnknownDevice, "unknown device")
	case errors.Is(err, devices.ErrRevoked):
		return nil, refuse(wire.CloseRevoked, "revoked device")
	case err != nil:
		return nil, refuse(wire.CloseInternal, "device list unreadable")
	}
	reply, _ := json.Marshal(wire.Reply{Relay: r.Version, DeviceID: dev.ID})
	m2, cs1, cs2, err := hs.WriteMessage(nil, reply)
	if err != nil || cs1 == nil || cs2 == nil {
		return nil, refuse(wire.CloseInternal, "message 2")
	}
	if err := c.WriteMessage(m2); err != nil {
		return nil, err
	}
	// cs1 carries initiator to responder, cs2 responder to initiator.
	return &Result{Mode: wire.ModeSession, Device: dev, Recv: cs1, Send: cs2}, nil
}

// authorize is the device check of a session, the same under both protocols.
func (r *Responder) authorize(hs *noise.HandshakeState) (devices.Device, error) {
	if !wire.CanonicalKey(hs.PeerStatic()) {
		return devices.Device{}, refuse(wire.CloseUnknownDevice, "non-canonical device key")
	}
	dev, err := r.Devices.Authorize(hs.PeerStatic())
	switch {
	case errors.Is(err, devices.ErrUnknown):
		return dev, refuse(wire.CloseUnknownDevice, "unknown device")
	case errors.Is(err, devices.ErrRevoked):
		return dev, refuse(wire.CloseRevoked, "revoked device")
	case err != nil:
		return dev, refuse(wire.CloseInternal, "device list unreadable")
	}
	return dev, nil
}

// session2 is a protocol 2 session: the same checks, message 1's payload
// read with what rides in it, and message 2's payload from Session2.
func (r *Responder) session2(c Conn, hs *noise.HandshakeState, payload []byte) (*Result, error) {
	var hello wire.Hello2
	if err := json.Unmarshal(payload, &hello); err != nil {
		return nil, refuse(wire.CloseProtocol, "message 1 payload is not JSON")
	}
	if hello.Mode != wire.ModeSession {
		return nil, refuse(wire.CloseProtocol, "IK with a mode other than session")
	}
	dev, err := r.authorize(hs)
	if err != nil {
		return nil, err
	}
	if r.Session2 == nil {
		return nil, refuse(wire.CloseInternal, "no protocol 2 session")
	}
	rep := r.Session2(dev, hello)
	rep.Relay, rep.DeviceID = r.Version, dev.ID
	if rep.Caps == nil {
		rep.Caps = []string{}
	}
	reply, err := json.Marshal(rep)
	if err != nil {
		return nil, refuse(wire.CloseInternal, "message 2 payload")
	}
	m2, cs1, cs2, err := hs.WriteMessage(nil, reply)
	if err != nil || cs1 == nil || cs2 == nil {
		return nil, refuse(wire.CloseInternal, "message 2")
	}
	if err := c.WriteMessage(m2); err != nil {
		return nil, err
	}
	return &Result{Mode: wire.ModeSession, Device: dev, Recv: cs1, Send: cs2, Hello: hello, Reply: rep}, nil
}

func (r *Responder) pair(c Conn, hs *noise.HandshakeState, payload []byte) (*Result, error) {
	hello, err := parseHello(payload)
	if err != nil {
		return nil, err
	}
	if hello.Mode != wire.ModePair {
		return nil, refuse(wire.CloseProtocol, "IKpsk2 with a mode other than pair")
	}
	inv, ok := r.Invites.Live(hello.Invite)
	if !ok {
		return nil, refuse(wire.CloseInvite, "no live invite with that id")
	}
	pub := hs.PeerStatic()
	if !wire.CanonicalKey(pub) {
		return nil, refuse(wire.CloseUnknownDevice, "non-canonical device key")
	}
	proposed, err := r.Devices.ProposeID(pub)
	switch {
	case errors.Is(err, devices.ErrRevoked):
		return nil, refuse(wire.CloseRevoked, "revoked key tried to pair")
	case err != nil:
		return nil, refuse(wire.CloseInternal, "device list unreadable")
	}
	if err := hs.SetPresharedKey(inv.Secret); err != nil {
		return nil, refuse(wire.CloseInternal, "psk")
	}
	reply, _ := json.Marshal(wire.Reply{Relay: r.Version, DeviceID: proposed})
	m2, cs1, cs2, err := hs.WriteMessage(nil, reply)
	if err != nil || cs1 == nil || cs2 == nil {
		return nil, refuse(wire.CloseInternal, "message 2")
	}
	if err := c.WriteMessage(m2); err != nil {
		return nil, err
	}

	// The phone has proved it knows the PSK only once its first transport
	// message decrypts.
	ct, err := c.ReadMessage()
	if errors.Is(err, ErrNotBinary) {
		return nil, refuse(wire.CloseProtocol, "text message")
	}
	if err != nil {
		return nil, err
	}
	pt, err := cs1.Decrypt(nil, nil, ct)
	if err != nil {
		r.Invites.Fail(inv.ID)
		return nil, refuse(wire.CloseInvite, "confirmation does not decrypt")
	}
	var conf wire.Confirm
	if json.Unmarshal(pt, &conf) != nil || conf.Confirm != wire.ConfirmValue {
		return nil, refuse(wire.CloseProtocol, "confirmation is not {\"confirm\":\"pair\"}")
	}
	if !r.Invites.Spend(inv.ID) {
		return nil, refuse(wire.CloseInvite, "invite spent or expired before confirmation")
	}
	dev, err := r.Devices.Pair(pub, inv.Name, proposed)
	if err != nil {
		r.Invites.Finish(inv.ID, nil)
		if errors.Is(err, devices.ErrRevoked) {
			return nil, refuse(wire.CloseRevoked, "key revoked during pairing")
		}
		return nil, refuse(wire.CloseInternal, "device list unwritable")
	}
	r.Invites.Finish(inv.ID, &dev)
	done, _ := json.Marshal(wire.Paired{Paired: true, DeviceID: dev.ID})
	out, err := cs2.Encrypt(nil, nil, done)
	if err != nil {
		return nil, refuse(wire.CloseInternal, "encrypt")
	}
	if err := c.WriteMessage(out); err != nil {
		return nil, err
	}
	return &Result{Mode: wire.ModePair, Device: dev}, nil
}
