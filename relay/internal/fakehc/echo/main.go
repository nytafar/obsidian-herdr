// Command echo is a fake `hc connect` that copies stdin to stdout, for the
// plugin's cross-language test (tests/relayCross.test.ts), which needs one
// on every OS.
package main

import (
	"os"

	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
)

func main() { os.Exit(fakehc.Run(fakehc.Conf{Mode: fakehc.Echo})) }
