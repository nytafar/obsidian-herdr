//go:build !windows

package relay

import (
	"os"
	"path/filepath"
	"syscall"

	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// checkCodexSocket checks path, built by codexSocket, and returns the
// socket to dial. Nobody but this user may have put it there:
//
//   - The managed folder is this user's, and nobody else can write to it.
//     The plugin makes it with umask 077.
//   - path is a socket of this user's, or a link to one. Codex 0.174.0 makes
//     the path it is told to listen on a symbolic link to a socket of its own
//     under /tmp/codex-daemon-<uid>/ (measured on Linux), so one link is
//     followed: to an absolute path that is itself a socket, not a link, of
//     this user's, in a folder of this user's that nobody else can write to.
//
// The socket's own path is returned, so the dial follows no link the check
// did not read.
func checkCodexSocket(path string) (string, error) {
	notManaged := func(why string) error { return refuseCodex(wire.CodexNotManaged, why) }
	if err := privateDir(filepath.Dir(path)); err != nil {
		if os.IsNotExist(err) {
			return "", refuseCodex(wire.CodexUnreachable, "the App Server's socket folder is missing")
		}
		return "", notManaged("the App Server's socket folder is not private to this user")
	}
	fi, err := os.Lstat(path)
	if err != nil {
		return "", refuseCodex(wire.CodexUnreachable, "the App Server's socket is missing")
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		if !ownedByMe(fi) {
			return "", notManaged("the App Server's socket is a link of another user's")
		}
		target, err := os.Readlink(path)
		if err != nil || !filepath.IsAbs(target) {
			return "", notManaged("the App Server's socket is a link to no absolute path")
		}
		target = filepath.Clean(target)
		// The target's folder itself must not be a link: one in a shared
		// folder could be swapped between this check and the dial.
		if pfi, err := os.Lstat(filepath.Dir(target)); err == nil && pfi.Mode()&os.ModeSymlink != 0 {
			return "", notManaged("the App Server's socket is in a folder that is a link")
		}
		if err := privateDir(filepath.Dir(target)); err != nil {
			if os.IsNotExist(err) {
				return "", refuseCodex(wire.CodexUnreachable, "the App Server's socket is missing")
			}
			return "", notManaged("the App Server's socket is in a folder others can write to")
		}
		if fi, err = os.Lstat(target); err != nil {
			return "", refuseCodex(wire.CodexUnreachable, "the App Server's socket is missing")
		}
		path = target
	}
	if fi.Mode()&os.ModeSocket == 0 || !ownedByMe(fi) {
		return "", notManaged("the App Server's socket is not a socket of this user's")
	}
	return path, nil
}

// privateDir checks that dir, links followed, is a folder of this user's
// that nobody else can write to.
func privateDir(dir string) error {
	fi, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !fi.IsDir() || !ownedByMe(fi) || fi.Mode().Perm()&0o022 != 0 {
		return os.ErrPermission
	}
	return nil
}

func ownedByMe(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Getuid())
}
