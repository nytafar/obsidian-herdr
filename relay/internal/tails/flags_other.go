//go:build !unix

package tails

import "os"

const openFlags = os.O_RDONLY

// dirOpenFlags opens a folder for List. Windows has no FIFOs in folders, and
// the handle's type is checked after the open.
const dirOpenFlags = os.O_RDONLY
