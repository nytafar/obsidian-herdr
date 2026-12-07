package relay

import (
	"context"
	"time"
)

// maxPingWait bounds how long one ping's answer is waited for, however much
// was sent ahead of it.
const maxPingWait = 5 * time.Minute

// keepAlive pings a socket every PingEvery and drops it when no pong comes
// in time (spec section 4.7): a phone that was frozen or lost its network
// stops holding a session, its hc and its slot. It runs for sockets of both
// protocols and returns when ended closes.
//
// A ping travels behind everything sent before it, and what the socket took
// may still sit in the buffers between here and the phone (the kernel's,
// tailscale serve's, the tunnel's): megabytes, after a transcript. On a slow
// link the pong then comes late from a phone that is there. So the wait is
// PingWait plus the time the unconfirmed bytes take at PingRate, and a ping
// that still goes unanswered counts only when nothing moved on the socket
// meanwhile, in either direction. An idle dead socket is dropped after
// PingWait; one that died under a megabyte, about a minute later.
//
// A pong is only seen while the socket is being read. stalled, when set,
// reports that the session has stopped reading on purpose (protocol 1 waits
// for hc when hc has stopped taking input); a ping that fails then proves
// nothing and is not counted.
func (s *Server) keepAlive(ping func(context.Context) error, ended <-chan struct{}, traffic func() (sent, received uint64), stalled func() bool, drop func()) {
	t := time.NewTicker(s.PingEvery)
	defer t.Stop()
	var confirmed uint64 // bytes sent before the last ping that was answered
	for {
		select {
		case <-ended:
			return
		case <-t.C:
		}
		sent, received := traffic()
		wait := s.PingWait + time.Duration(float64(sent-confirmed)/float64(s.PingRate)*float64(time.Second))
		ctx, cancel := context.WithTimeout(context.Background(), min(wait, maxPingWait))
		err := ping(ctx)
		cancel()
		if err == nil {
			confirmed = sent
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
		if nowSent, nowReceived := traffic(); nowSent != sent || nowReceived != received {
			continue // something moved: the peer, or the buffers ahead of it
		}
		drop()
		return
	}
}
