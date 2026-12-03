//go:build unix

package tails

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A FIFO named like a transcript must be refused, and the open must not
// wait for a writer.
func TestFIFOIsRefusedWithoutBlocking(t *testing.T) {
	e := newEnv(t)
	p := filepath.Join(e.root, "p", "fifo.jsonl")
	if err := syscall.Mkfifo(p, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- e.s.Check(p) }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("fifo: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("opening a FIFO blocked")
	}
	expectRefused(t, e.s, p, ErrForbidden)
}

func TestSocketIsRefused(t *testing.T) {
	e := newEnv(t)
	// Socket paths are short-limited; use a short root of its own.
	dir, err := os.MkdirTemp("", "tl")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	dir, _ = filepath.EvalSymlinks(dir)
	p := filepath.Join(dir, "s.jsonl")
	l, err := net.Listen("unix", p)
	if err != nil {
		t.Skipf("unix socket: %v", err)
	}
	defer l.Close()
	s, _ := New(Config{Roots: []string{dir}})
	defer s.Close()
	expectRefused(t, s, p, ErrForbidden)
	_ = e
}

// An unreadable file is refused, not reported as missing.
func TestUnreadableIsForbidden(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads everything")
	}
	e := newEnv(t)
	p := e.file("locked.jsonl", "a\n")
	os.Chmod(p, 0)
	expectRefused(t, e.s, p, ErrForbidden)
}
