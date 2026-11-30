//go:build !windows

package perm

import "os"

// MkdirAll makes dir and its parents; a directory it creates is 0700. An
// existing one is left as it is.
func MkdirAll(dir string) error { return os.MkdirAll(dir, 0o700) }

// CreateExcl creates path for writing, failing with an error that matches
// os.ErrExist when it is there already. The file is private from the start.
func CreateExcl(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
}

// Protect makes path private: mode 0600.
func Protect(path string) error { return os.Chmod(path, 0o600) }

// ProtectFile makes an open file private: mode 0600.
func ProtectFile(f *os.File) error { return f.Chmod(0o600) }

// Exposed reports whether path is readable or writable by group or others.
// A missing file is not exposed.
func Exposed(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode().Perm()&0o077 != 0
}

// FixCommand is the command that makes path private by hand.
func FixCommand(path string) string { return "chmod 600 " + path }
