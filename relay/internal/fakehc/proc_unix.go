//go:build !windows

package fakehc

import "syscall"

// Alive reports whether pid still runs.
func Alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

// Kill ends pid at once.
func Kill(pid int) { syscall.Kill(pid, syscall.SIGKILL) } //nolint:errcheck

// breakawayAttr: nothing to break away from on Unix.
func breakawayAttr() *syscall.SysProcAttr { return nil }
