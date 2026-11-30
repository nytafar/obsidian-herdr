// Command gjetr-relay lets Gjetr on a phone reach herdr-core on this host:
// one `hc connect` per WebSocket, under a Noise handshake with keys paired
// per device. See relay/README.md.
package main

import (
	"os"

	"github.com/nytafar/obsidian-herdr/relay/internal/cli"
)

// version is set at release build time: -ldflags "-X main.version=1.0.0".
var version = "0.0.0-dev"

func main() {
	os.Exit(cli.Run(os.Args[1:], cli.DefaultEnv(version)))
}
