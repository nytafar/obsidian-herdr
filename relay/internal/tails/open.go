package tails

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"syscall"
)

// Errors a caller tells apart. Kind maps them to the wire's error kinds.
var (
	// ErrForbidden: the path is not a transcript under the roots, or what was
	// opened is not one. Nothing about the file is revealed.
	ErrForbidden = errors.New("tails: forbidden")
	// ErrNotFound: the path is allowed but nothing is there.
	ErrNotFound = errors.New("tails: not found")
	// ErrGone: the file is no longer the one a page or read was made for
	// (replaced, truncated or rotated). A tail itself restarts instead.
	ErrGone = errors.New("tails: file changed")
	// ErrBadOffset: an offset that is not a line start of the file as it is.
	ErrBadOffset = errors.New("tails: not a line start")
	// ErrTooLarge: a read longer than MaxRead, or a tail or page of a file
	// larger than Config.MaxFileSize.
	ErrTooLarge = errors.New("tails: read too large")
	// ErrClosed: the tail or the service is closed.
	ErrClosed = errors.New("tails: closed")
	// ErrLimit: the service is at one of its own limits: Config.MaxTails
	// tails open, or no room for another index in Config.MaxIndexBytes.
	ErrLimit = errors.New("tails: limit reached")
)

// Kind names an error with the wire's kinds: "forbidden", "not_found",
// "gone", "bad_offset", "too_large", "closed", "limit" or "io".
func Kind(err error) string {
	switch {
	case errors.Is(err, ErrForbidden):
		return "forbidden"
	case errors.Is(err, ErrNotFound):
		return "not_found"
	case errors.Is(err, ErrGone):
		return "gone"
	case errors.Is(err, ErrBadOffset):
		return "bad_offset"
	case errors.Is(err, ErrTooLarge):
		return "too_large"
	case errors.Is(err, ErrClosed):
		return "closed"
	case errors.Is(err, ErrLimit):
		return "limit"
	}
	return "io"
}

var hostRules = rules{windows: runtime.GOOS == "windows"}

// root is one transcript root.
type root struct {
	path string // as configured, absolute and clean
}

// roots is the allow-list.
type roots struct {
	dirs  []root
	rules rules
}

func newRoots(paths []string, r rules) (roots, error) {
	out := roots{rules: r}
	for _, p := range paths {
		if p == "" {
			continue
		}
		c := filepath.Clean(p)
		if !filepath.IsAbs(c) {
			return roots{}, fmt.Errorf("tails: root %q is not absolute", p)
		}
		out.dirs = append(out.dirs, root{path: c})
	}
	return out, nil
}

// match finds the root a clean path lies under and the path below it. A root
// matches in its configured spelling and in its resolved one (a phone may name
// "~/.claude/..." where "~/.claude" is a symlink, or the target).
func (rs roots) match(p string) (dir, rel string, ok bool) {
	for _, r := range rs.dirs {
		if rel, ok := rs.rules.within(p, r.path); ok {
			return r.path, rel, true
		}
	}
	for _, r := range rs.dirs {
		real, err := filepath.EvalSymlinks(r.path)
		if err != nil || real == r.path {
			continue
		}
		if rel, ok := rs.rules.within(p, real); ok {
			return r.path, rel, true
		}
	}
	return "", "", false
}

// check is the lexical half of the path check: the path in its one spelling,
// the root it is under and the path below that root. want is fileKind or
// dirKind.
func (rs roots) check(p string, want kind) (clean, dir, rel string, err error) {
	clean, err = rs.rules.clean(p)
	if err != nil {
		return "", "", "", ErrForbidden
	}
	dir, rel, ok := rs.match(clean)
	if !ok {
		return "", "", "", ErrForbidden
	}
	if want == fileKind && (rel == "" || !isTranscriptName(clean, rs.rules)) {
		return "", "", "", ErrForbidden
	}
	if rel == "" {
		rel = "."
	}
	return clean, dir, rel, nil
}

type kind int

const (
	fileKind kind = iota
	dirKind
)

// located is where a path that passed the check lies: its one spelling, the
// root it is under, as configured, and the path below that root.
type located struct {
	clean, dir, rel string
}

// open is the whole path check. It opens first and verifies what was opened:
//
//  1. the lexical check (check);
//  2. the open, through os.Root on the root directory, which follows
//     symlinks but refuses any that lead out of the root, without a window
//     between check and use (openat walk on Unix);
//  3. on the handle: a regular file with one link (or a directory for
//     dirKind), and the path the system names for the handle (finalPath)
//     lies under the root's own path, read the same way, and for a file ends
//     in ".jsonl". A platform that cannot name it refuses everything.
//
// The open never blocks on a FIFO (O_NONBLOCK) and never takes a terminal.
func (rs roots) open(p string, want kind) (*os.File, located, error) {
	clean, dir, rel, err := rs.check(p, want)
	if err != nil {
		return nil, located{}, err
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		return nil, located{}, classify(err)
	}
	f, err := r.OpenFile(rel, openFlags, 0)
	r.Close()
	if err != nil {
		return nil, located{}, classify(err)
	}
	fi, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, located{}, fmt.Errorf("tails: stat: %w", err)
	}
	if (want == fileKind && !fi.Mode().IsRegular()) || (want == dirKind && !fi.IsDir()) {
		f.Close()
		return nil, located{}, ErrForbidden
	}
	if want == fileKind {
		// A hard link is a second name for the same file, and nothing on the
		// path shows it: a name in a root could be a key outside. A file with
		// more than one name is refused; an unknown count is refused too.
		if n, err := linkCount(f, fi); err != nil || n != 1 {
			f.Close()
			return nil, located{}, ErrForbidden
		}
	}
	if err := verifyFinal(f, dir, want, rs.rules); err != nil {
		f.Close()
		return nil, located{}, err
	}
	return f, located{clean: clean, dir: dir, rel: rel}, nil
}

// list reads a folder under the roots. The folder is opened through os.Root
// as files are, without blocking and as a folder (so a FIFO is refused by the
// open, not waited on), checked the same way, and each entry is looked at
// through the same root, so nothing outside it is ever touched.
func (rs roots) list(p string) ([]Entry, error) {
	_, dir, rel, err := rs.check(p, dirKind)
	if err != nil {
		return nil, err
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		return nil, classify(err)
	}
	defer r.Close()
	f, err := r.OpenFile(rel, dirOpenFlags, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOTDIR) {
			// Something that is not a folder (a file, a FIFO, a link to
			// one) is forbidden; a missing folder on the way is not found.
			_, lerr := r.Lstat(rel)
			if lerr == nil {
				return nil, ErrForbidden
			}
			return nil, classify(lerr)
		}
		return nil, classify(err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("tails: stat: %w", err)
	}
	if !fi.IsDir() {
		return nil, ErrForbidden
	}
	if err := verifyFinal(f, dir, dirKind, rs.rules); err != nil {
		return nil, err
	}
	des, err := f.ReadDir(MaxList)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("tails: read folder: %w", err)
	}
	out := make([]Entry, 0, len(des))
	for _, de := range des {
		en := Entry{Name: de.Name(), Dir: de.IsDir()}
		if li, err := r.Lstat(filepath.Join(rel, de.Name())); err == nil {
			en.Dir = li.IsDir()
			if li.Mode().IsRegular() {
				en.Size = li.Size()
			}
		}
		out = append(out, en)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// finalPath names the file an open handle is on: /proc/self/fd on Linux,
// F_GETPATH on macOS, GetFinalPathNameByHandle on Windows; elsewhere it fails.
// A variable so tests can make it fail.
var finalPath = finalPathOS

// verifyFinal checks the path the system gives for the open handle against
// the root's. A platform or a handle that gives no path fails the check.
func verifyFinal(f *os.File, dir string, want kind, r rules) error {
	got, err := finalPath(f)
	if err != nil {
		return ErrForbidden
	}
	d, err := os.Open(dir)
	if err != nil {
		return classify(err)
	}
	rootPath, err := finalPath(d)
	d.Close()
	if err != nil {
		return ErrForbidden
	}
	rel, in := r.within(got, rootPath)
	if !in {
		return ErrForbidden
	}
	if want == fileKind && (rel == "" || !isTranscriptName(got, r)) {
		return ErrForbidden
	}
	return nil
}

// classify maps an open error: missing is not_found, running out of
// descriptors is io, and every other refusal (a symlink out of the root, a
// socket, permissions) is forbidden.
func classify(err error) error {
	switch {
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return ErrNotFound
	case errors.Is(err, syscall.EMFILE), errors.Is(err, syscall.ENFILE):
		return fmt.Errorf("tails: open: %w", err)
	}
	return ErrForbidden
}

// normalizeWindowsFinal turns GetFinalPathNameByHandle's "\\?\C:\x" into
// "C:\x" and "\\?\UNC\srv\x" into "\\srv\x".
func normalizeWindowsFinal(p string) string {
	if rest, ok := strings.CutPrefix(p, `\\?\UNC\`); ok {
		return `\\` + rest
	}
	return strings.TrimPrefix(p, `\\?\`)
}
