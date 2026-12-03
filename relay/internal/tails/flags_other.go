//go:build !unix

package tails

import "os"

const openFlags = os.O_RDONLY
