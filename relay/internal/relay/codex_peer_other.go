//go:build !linux && !darwin

package relay

import (
	"errors"
	"net"
)

// codexPeerUID cannot be read here, so no App Server socket is trusted:
// the relay offers Codex pipes on Linux and macOS only.
func codexPeerUID(net.Conn) (int, error) {
	return -1, errors.New("peer credentials are not read on this platform")
}
