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

// List on a FIFO inside a root must answer at once, not wait for a writer:
// the folder is opened without blocking and as a folder.
func TestListOnAFIFODoesNotBlock(t *testing.T) {
	e := newEnv(t)
	p := filepath.Join(e.root, "p", "hold")
	if err := syscall.Mkfifo(p, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	done := make(chan error, 1)
	go func() { _, err := e.s.List(p); done <- err }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("list of a FIFO: %v, want forbidden", err)
		}
	case <-time.After(2 * time.Second):
		// Unblock the stuck open so the test can end.
		if w, err := os.OpenFile(p, os.O_WRONLY, 0); err == nil {
			w.Close()
		}
		<-done
		t.Fatal("List on a FIFO blocked until a writer opened it")
	}
	// The same behind an in-root symlink.
	symlink(t, "hold", filepath.Join(e.root, "p", "holdlink"))
	go func() { _, err := e.s.List(filepath.Join(e.root, "p", "holdlink")); done <- err }()
	select {
	case err := <-done:
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("list of a FIFO link: %v, want forbidden", err)
		}
	case <-time.After(2 * time.Second):
		if w, err := os.OpenFile(p, os.O_WRONLY, 0); err == nil {
			w.Close()
		}
		<-done
		t.Fatal("List on a FIFO behind a symlink blocked")
	}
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
