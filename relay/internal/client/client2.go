package client

// Protocol 2 (the relay v2 spec, section 4): the handshake with its larger
// payloads, and one socket's control messages and pipes. The tests drive the
// daemon with it; the JS client in the plugin is held to the same bytes.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/handshake"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// DialOffer opens a WebSocket offering these subprotocols, in order, and
// returns the protocol version the relay chose (1 or 2).
func DialOffer(ctx context.Context, url string, httpClient *http.Client, offer ...string) (*wsconn.Conn, int, error) {
	ws, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{Subprotocols: offer, HTTPClient: httpClient})
	if err != nil {
		return nil, 0, err
	}
	proto := 0
	switch ws.Subprotocol() {
	case wire.Subprotocol2:
		proto = 2
	case wire.Subprotocol:
		proto = 1
	default:
		ws.CloseNow() //nolint:errcheck
		return nil, 0, fmt.Errorf("relay chose %q", ws.Subprotocol())
	}
	ws.SetReadLimit(wire.MaxMessage)
	return wsconn.New(context.Background(), ws), proto, nil
}

// Session2 is an open protocol 2 socket.
type Session2 struct {
	Conn  handshake.Conn
	Reply wire.Reply2
	// M1 is message 1 as it was sent, for tests that replay it.
	M1 []byte

	sendMu sync.Mutex
	send   *noise.CipherState
	recv   *noise.CipherState
	joiner wire.Joiner
}

// Open2 runs the session handshake under protocol 2's prologue with hello
// as message 1's payload (its mode is set here).
func Open2(c handshake.Conn, relayPub []byte, device noise.DHKey, hello wire.Hello2) (*Session2, error) {
	hello.Mode = wire.ModeSession
	hs, err := noise.NewHandshakeState(wire.IKConfigFor(2, true, device, relayPub))
	if err != nil {
		return nil, err
	}
	payload, _ := json.Marshal(hello)
	m1, _, _, err := hs.WriteMessage(nil, payload)
	if err != nil {
		return nil, err
	}
	if err := c.WriteMessage(m1); err != nil {
		return nil, err
	}
	m2, err := c.ReadMessage()
	if err != nil {
		return nil, err
	}
	rp, cs1, cs2, err := hs.ReadMessage(nil, m2)
	if err != nil {
		return nil, err
	}
	if cs1 == nil || cs2 == nil {
		return nil, errors.New("handshake did not complete")
	}
	s := &Session2{Conn: c, M1: m1, send: cs1, recv: cs2}
	if err := json.Unmarshal(rp, &s.Reply); err != nil {
		return nil, err
	}
	return s, nil
}

// SendRaw sends one transport plaintext as it is. Safe from several
// goroutines: the nonce order and the socket's order are one.
func (s *Session2) SendRaw(pt []byte) error {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	ct, err := s.send.Encrypt(nil, nil, pt)
	if err != nil {
		return err
	}
	return s.Conn.WriteMessage(ct)
}

// Control sends a bodiless control message; header is marshalled as JSON.
func (s *Session2) Control(header any) error {
	msgs, err := wire.EncodeControl(header, nil, false)
	if err != nil {
		return err
	}
	return s.SendRaw(msgs[0])
}

// PipeWrite sends p as data of pipe n, split to fit transport messages.
func (s *Session2) PipeWrite(n int, p []byte) error {
	for len(p) > 0 {
		k := min(len(p), wire.MaxPlaintext-1)
		pt := append([]byte{wire.PipeType(n)}, p[:k]...)
		if err := s.SendRaw(pt); err != nil {
			return err
		}
		p = p[k:]
	}
	return nil
}

// Message is one thing the relay sent: bytes of a pipe (Pipe above 0), or a
// whole control message.
type Message struct {
	Pipe int
	Data []byte

	Header wire.Header
	// RawHeader is the header's JSON as the relay wrote it.
	RawHeader []byte
	// Body is the whole body, put together and inflated.
	Body []byte
	// Deflated and Parts say how the body travelled.
	Deflated bool
	Parts    int
}

// Next reads until a pipe message or a whole control message has arrived.
func (s *Session2) Next() (Message, error) {
	parts := 0
	for {
		ct, err := s.Conn.ReadMessage()
		if err != nil {
			return Message{}, err
		}
		pt, err := s.recv.Decrypt(nil, nil, ct)
		if err != nil {
			return Message{}, err
		}
		if len(pt) == 0 {
			return Message{}, errors.New("empty plaintext")
		}
		if n, ok := wire.PipeOf(pt[0]); ok {
			return Message{Pipe: n, Data: pt[1:]}, nil
		}
		flags, hb, body, err := wire.ParseControl(pt)
		if err != nil {
			return Message{}, err
		}
		var h wire.Header
		if err := json.Unmarshal(hb, &h); err != nil {
			return Message{}, err
		}
		parts++
		whole, done, err := s.joiner.Add(flags, h, body)
		if err != nil {
			return Message{}, err
		}
		if done {
			return Message{Header: h, RawHeader: hb, Body: whole, Deflated: flags&wire.FlagDeflate != 0, Parts: parts}, nil
		}
	}
}
