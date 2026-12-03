//go:build windows

package tails

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

// junction makes a directory junction (mklink /J), which needs no privilege.
func junction(t *testing.T, target, link string) {
	t.Helper()
	out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput()
	if err != nil {
		t.Skipf("mklink /J: %v %s", err, out)
	}
}

// shortName is the 8.3 name of a path, or "" when the volume makes none.
func shortName(t *testing.T, p string) string {
	t.Helper()
	in, err := windows.UTF16PtrFromString(p)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]uint16, 1024)
	n, err := windows.GetShortPathName(in, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 || int(n) >= len(buf) {
		return ""
	}
	s := windows.UTF16ToString(buf[:n])
	if s == p {
		return ""
	}
	return s
}

// A junction in a root to a folder outside it is refused, for a file under it
// and for the folder itself.
func TestJunctionOutOfTheRootIsRefused(t *testing.T) {
	e := newEnv(t)
	os.WriteFile(filepath.Join(e.outside, "s.jsonl"), []byte(secret), 0o600)
	j := filepath.Join(e.root, "p", "j")
	junction(t, e.outside, j)
	expectRefused(t, e.s, filepath.Join(j, "s.jsonl"), ErrForbidden)
	if _, err := e.s.List(j); !errors.Is(err, ErrForbidden) {
		t.Fatalf("list through a junction out: %v", err)
	}
	if _, err := e.s.Open(OpenOptions{Path: filepath.Join(j, "s.jsonl")}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("open through a junction out: %v", err)
	}
}

// A junction in a root to a folder in the same root: a junction's target is
// absolute, which os.Root refuses as it refuses absolute symlinks. Either
// way nothing outside is reached; the outcome is recorded.
func TestJunctionInsideTheRoot(t *testing.T) {
	e := newEnv(t)
	e.file("good.jsonl", "ok\n")
	os.MkdirAll(filepath.Join(e.root, "q"), 0o700)
	j := filepath.Join(e.root, "q", "j")
	junction(t, filepath.Join(e.root, "p"), j)
	err := e.s.Check(filepath.Join(j, "good.jsonl"))
	if err != nil && !errors.Is(err, ErrForbidden) {
		t.Fatalf("junction inside: %v", err)
	}
	t.Logf("a junction inside the root: %v", err)
}

// 8.3 short names: a folder named by its short name is the same folder, and
// the handle's final path (the long name) lies in the root, so it is served.
// A file's short name ends in a three-letter extension, never ".jsonl", so
// it is refused before the open. A transcript's handle opened by its short
// name has a final path that is its long name.
func TestShortNames(t *testing.T) {
	e := newEnv(t)
	dir := filepath.Join(e.root, "p", "a-rather-long-folder-name")
	os.MkdirAll(dir, 0o700)
	long := filepath.Join(dir, "a-transcript-with-a-long-name.jsonl")
	os.WriteFile(long, []byte("ok\n"), 0o600)
	sdir := shortName(t, dir)
	sfile := shortName(t, long)
	if sdir == "" || sfile == "" {
		t.Skip("no 8.3 names on this volume")
	}
	t.Logf("short folder %s, short file %s", sdir, sfile)
	// GetShortPathName shortens every component, the root's too: that
	// spelling of the root is not the configured one and is refused.
	expectRefused(t, e.s, filepath.Join(sdir, filepath.Base(long)), ErrForbidden)
	// Only the folder below the root by its short name.
	shortDir := filepath.Join(e.root, "p", filepath.Base(sdir))
	viaShortDir := filepath.Join(shortDir, filepath.Base(long))
	if err := e.s.Check(viaShortDir); err != nil {
		t.Fatalf("a transcript through a short folder name: %v", err)
	}
	expectRefused(t, e.s, filepath.Join(dir, filepath.Base(sfile)), ErrForbidden)
	expectRefused(t, e.s, sfile, ErrForbidden)
	f, err := os.Open(sfile)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	got, err := finalPath(f)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.EqualFold(got, long) {
		t.Fatalf("final path of a short name: %s, want %s", got, long)
	}
	if err := verifyFinal(f, e.root, fileKind, hostRules); err != nil {
		t.Fatalf("handle opened by a short name refused: %v", err)
	}
	// A non-transcript under a short folder name is still refused by its
	// final name.
	os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x\n"), 0o600)
	expectRefused(t, e.s, filepath.Join(shortDir, "notes.txt"), ErrForbidden)
	// A .jsonl symlink to it, reached through the short folder name, is
	// refused by the handle's final name.
	if err := os.Symlink("notes.txt", filepath.Join(dir, "n.jsonl")); err == nil {
		expectRefused(t, e.s, filepath.Join(shortDir, "n.jsonl"), ErrForbidden)
	}
}

// The root spelled in another case is the same root on Windows, and the
// handle check compares the names the system gives, which agree.
func TestCaseOfTheRoot(t *testing.T) {
	e := newEnv(t)
	good := e.file("good.jsonl", "ok\n")
	if err := e.s.Check(strings.ToLower(good)); err != nil {
		t.Fatalf("lower case: %v", err)
	}
	if err := e.s.Check(strings.ToUpper(good[:3]) + good[3:]); err != nil {
		t.Fatalf("upper case drive: %v", err)
	}
}
