//go:build unix

package tails

import "syscall"

// openFlags: read only, never wait for a FIFO's writer, never become a
// controlling terminal.
const openFlags = syscall.O_RDONLY | syscall.O_NONBLOCK | syscall.O_NOCTTY
