// Command echo is a fake `hc connect` that copies stdin to stdout, for the
// plugin's cross-language test (tests/relayCross.test.ts), which needs one
// on every OS. With GJETR_FAKEHC_TERMINALS naming a file, the relay's own
// core connection gets that file as its terminal list (fakehc.Conf).
package main

import (
	"os"

	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
)

func main() {
	os.Exit(fakehc.Run(fakehc.Conf{Mode: fakehc.Echo, Terminals: os.Getenv("GJETR_FAKEHC_TERMINALS")}))
}
