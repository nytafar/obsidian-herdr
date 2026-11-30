// Package client is a Go client for the relay: both handshakes exactly as
// spec section 8 pins them, and the encrypted byte stream after. The tests
// drive the daemon with it, and the JS client in the plugin is held to the
// same behaviour.
package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/handshake"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// Dial opens a WebSocket to url offering the relay's subprotocol.
// httpClient may be nil.
func Dial(ctx context.Context, url string, httpClient *http.Client) (*wsconn.Conn, error) {
	ws, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		Subprotocols: []string{wire.Subprotocol},
		HTTPClient:   httpClient,
	})
	if err != nil {
		return nil, err
	}
	if ws.Subprotocol() != wire.Subprotocol {
		ws.CloseNow()
		return nil, fmt.Errorf("relay did not accept %s", wire.Subprotocol)
	}
	ws.SetReadLimit(wire.MaxMessage)
	return wsconn.New(context.Background(), ws), nil
}

// NewDeviceKey makes a device's static key pair.
func NewDeviceKey() (noise.DHKey, error) {
	return wire.CipherSuite.GenerateKeypair(nil)
}

// Session is an open, encrypted session with hc on the other side.
type Session struct {
	Conn  handshake.Conn
	Reply wire.Reply
	send  *noise.CipherState
	recv  *noise.CipherState
}

// Open runs the session handshake (Noise_IK, mode "session").
func Open(c handshake.Conn, relayPub []byte, device noise.DHKey, hello wire.Hello) (*Session, error) {
	hello.Mode = wire.ModeSession
	hs, err := noise.NewHandshakeState(wire.IKConfig(true, device, relayPub))
	if err != nil {
		return nil, err
	}
	reply, send, recv, err := Run(c, hs, hello)
	if err != nil {
		return nil, err
	}
	return &Session{Conn: c, Reply: reply, send: send, recv: recv}, nil
}

// Pair runs the pairing handshake (Noise_IKpsk2 with the invite secret as
// PSK, mode "pair", the invite id in the payload), sends the confirmation and
// reads the relay's answer. The relay closes with 1000 afterwards.
func Pair(c handshake.Conn, relayPub []byte, device noise.DHKey, secret []byte, hello wire.Hello) (wire.Reply, wire.Paired, error) {
	hello.Mode = wire.ModePair
	hello.Invite = wire.InviteID(secret)
	hs, err := noise.NewHandshakeState(wire.IKpsk2Config(true, device, relayPub, secret))
	if err != nil {
		return wire.Reply{}, wire.Paired{}, err
	}
	reply, send, recv, err := Run(c, hs, hello)
	if err != nil {
		return reply, wire.Paired{}, err
	}
	conf, _ := json.Marshal(wire.Confirm{Confirm: wire.ConfirmValue})
	ct, err := send.Encrypt(nil, nil, conf)
	if err != nil {
		return reply, wire.Paired{}, err
	}
	if err := c.WriteMessage(ct); err != nil {
		return reply, wire.Paired{}, err
	}
	m, err := c.ReadMessage()
	if err != nil {
		return reply, wire.Paired{}, err
	}
	pt, err := recv.Decrypt(nil, nil, m)
	if err != nil {
		return reply, wire.Paired{}, err
	}
	var p wire.Paired
	if err := json.Unmarshal(pt, &p); err != nil {
		return reply, p, err
	}
	return reply, p, nil
}

// Run writes message 1 with hello as its payload and reads message 2. It
// returns the reply and the send and receive cipher states. Exported so tests
// can run a handshake with a hand-made state (a wrong prologue, a mode that
// does not match the pattern).
func Run(c handshake.Conn, hs *noise.HandshakeState, hello wire.Hello) (wire.Reply, *noise.CipherState, *noise.CipherState, error) {
	var reply wire.Reply
	payload, _ := json.Marshal(hello)
	m1, _, _, err := hs.WriteMessage(nil, payload)
	if err != nil {
		return reply, nil, nil, err
	}
	if err := c.WriteMessage(m1); err != nil {
		return reply, nil, nil, err
	}
	m2, err := c.ReadMessage()
	if err != nil {
		return reply, nil, nil, err
	}
	rp, cs1, cs2, err := hs.ReadMessage(nil, m2)
	if err != nil {
		return reply, nil, nil, err
	}
	if cs1 == nil || cs2 == nil {
		return reply, nil, nil, errors.New("handshake did not complete")
	}
	if err := json.Unmarshal(rp, &reply); err != nil {
		return reply, nil, nil, err
	}
	// cs1 carries initiator to responder.
	return reply, cs1, cs2, nil
}

// Write sends p to hc, split into transport messages of at most
// wire.MaxPlaintext bytes. Writing nothing sends nothing.
func (s *Session) Write(p []byte) error {
	for len(p) > 0 {
		n := min(len(p), wire.MaxPlaintext)
		ct, err := s.send.Encrypt(nil, nil, p[:n])
		if err != nil {
			return err
		}
		if err := s.Conn.WriteMessage(ct); err != nil {
			return err
		}
		p = p[n:]
	}
	return nil
}

// EncryptRaw encrypts p as the next transport message without the empty
// check (for tests: an empty plaintext is a protocol error at the relay).
func (s *Session) EncryptRaw(p []byte) ([]byte, error) { return s.send.Encrypt(nil, nil, p) }

// Read returns the next chunk of hc's output.
func (s *Session) Read() ([]byte, error) {
	m, err := s.Conn.ReadMessage()
	if err != nil {
		return nil, err
	}
	return s.recv.Decrypt(nil, nil, m)
}
