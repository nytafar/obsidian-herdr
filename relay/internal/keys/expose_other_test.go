//go:build !windows

package keys

import (
	"os"
	"testing"
)

// expose makes path readable by others.
func expose(t *testing.T, path string) {
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
}
