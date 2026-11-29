// Package wsconn adapts a WebSocket connection to whole binary messages, as
// the handshake and the session pumps use it on both sides.
package wsconn

import (
	"context"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/handshake"
)

// Conn is a WebSocket connection carrying binary messages only.
type Conn struct {
	WS  *websocket.Conn
	ctx context.Context
}

// New wraps ws. ctx bounds every read and write; cancelling it closes the
// connection (coder/websocket's rule), so pass the connection's lifetime.
func New(ctx context.Context, ws *websocket.Conn) *Conn {
	return &Conn{WS: ws, ctx: ctx}
}

// ReadMessage returns the next message, or handshake.ErrNotBinary for text.
func (c *Conn) ReadMessage() ([]byte, error) {
	typ, data, err := c.WS.Read(c.ctx)
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageBinary {
		return nil, handshake.ErrNotBinary
	}
	return data, nil
}

// WriteMessage sends one binary message.
func (c *Conn) WriteMessage(p []byte) error {
	return c.WS.Write(c.ctx, websocket.MessageBinary, p)
}
