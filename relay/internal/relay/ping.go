package relay

import (
	"context"
	"time"

	"github.com/coder/websocket"
)

// keepAlive pings a socket every PingEvery and drops it when no pong comes
// within PingWait (spec section 4.7): a phone that was frozen or lost its
// network stops holding a session, its hc and its slot. It runs for sockets
// of both protocols and returns when ended closes.
//
// A pong is only seen while the socket is being read. stalled, when set,
// reports that the session has stopped reading on purpose (protocol 1 waits
// for hc when hc has stopped taking input); a ping that fails then proves
// nothing and is not counted.
func (s *Server) keepAlive(ws *websocket.Conn, ended <-chan struct{}, stalled func() bool, drop func()) {
	t := time.NewTicker(s.PingEvery)
	defer t.Stop()
	for {
		select {
		case <-ended:
			return
		case <-t.C:
		}
		ctx, cancel := context.WithTimeout(context.Background(), s.PingWait)
		err := ws.Ping(ctx)
		cancel()
		if err == nil {
			continue
		}
		select {
		case <-ended:
			return
		default:
		}
		if stalled != nil && stalled() {
			continue
		}
		drop()
		return
	}
}
