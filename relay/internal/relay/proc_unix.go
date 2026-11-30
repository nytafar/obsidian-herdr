//go:build !windows

package relay

import (
	"os/exec"
	"syscall"
)

// procTree is how a session ends hc and what hc started: on Unix, hc's own
// process group.
type procTree struct{}

// prepareHC puts hc in a process group of its own.
func prepareHC(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

// started runs once hc has started.
func (t *procTree) started(*exec.Cmd) error { return nil }

// term asks hc's group to stop (SIGTERM).
func (t *procTree) term(cmd *exec.Cmd) { syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) } //nolint:errcheck

// kill ends hc's group (SIGKILL).
func (t *procTree) kill(cmd *exec.Cmd) { syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) } //nolint:errcheck

// release runs once hc has been reaped.
func (t *procTree) release() {}

// treeWarning is what started could not do and the session logs; empty on Unix.
func (t *procTree) warning() string { return "" }
