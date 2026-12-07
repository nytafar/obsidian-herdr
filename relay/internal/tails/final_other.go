//go:build !linux && !windows

package tails

import "os"

// finalPath is not available here; the check rests on os.Root's walk and the
// file type.
func finalPath(*os.File) (string, bool, error) { return "", false, nil }
