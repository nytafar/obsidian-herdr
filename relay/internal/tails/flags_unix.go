//go:build unix

package tails

import "syscall"

// openFlags: read only, never wait for a FIFO's writer, never become a
// controlling terminal.
const openFlags = syscall.O_RDONLY | syscall.O_NONBLOCK | syscall.O_NOCTTY

// dirOpenFlags opens a folder for List: as openFlags, and the last component
// must be a folder, so a FIFO or a device is refused by the open itself.
const dirOpenFlags = openFlags | syscall.O_DIRECTORY
