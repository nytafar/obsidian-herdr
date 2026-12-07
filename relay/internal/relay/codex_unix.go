//go:build !windows

package relay

import (
	"os"
	"path/filepath"
	"syscall"

	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// checkCodexSocket checks that path, built by codexSocket, is a socket of
// this user's, not a link, in a folder of this user's that nobody else can
// write to: so no other user can put something else there for the relay to
// dial. The plugin makes that folder with umask 077.
func checkCodexSocket(path string) error {
	notManaged := func(why string) error { return refuseCodex(wire.CodexNotManaged, why) }
	uid := uint32(os.Getuid())
	dir, err := os.Stat(filepath.Dir(path))
	if err != nil {
		return refuseCodex(wire.CodexUnreachable, "the App Server's socket folder is missing")
	}
	if st, ok := dir.Sys().(*syscall.Stat_t); !dir.IsDir() || !ok || st.Uid != uid || dir.Mode().Perm()&0o022 != 0 {
		return notManaged("the App Server's socket folder is not private to this user")
	}
	fi, err := os.Lstat(path)
	if err != nil {
		return refuseCodex(wire.CodexUnreachable, "the App Server's socket is missing")
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); fi.Mode()&os.ModeSocket == 0 || !ok || st.Uid != uid {
		return notManaged("the App Server's socket is not a socket of this user's")
	}
	return nil
}
