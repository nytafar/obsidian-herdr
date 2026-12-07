//go:build windows

package relay

import "github.com/nytafar/obsidian-herdr/relay/internal/wire"

// checkCodexSocket refuses every socket: managed Codex runs on Linux and
// macOS hosts only, and codexOn never offers Codex pipes here.
func checkCodexSocket(string) (string, error) {
	return "", refuseCodex(wire.CodexNotManaged, "managed Codex does not run on a Windows host")
}
