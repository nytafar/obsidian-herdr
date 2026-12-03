package tails

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestUnixLexicalRefusals(t *testing.T) {
	r := rules{}
	ok := []string{
		"/home/me/.claude/projects/-x/abc.jsonl",
		"/a",
	}
	for _, p := range ok {
		if got, err := r.clean(p); err != nil || got != p {
			t.Errorf("%q refused: %v", p, err)
		}
	}
	bad := []string{
		"",
		"relative/x.jsonl",
		"./x.jsonl",
		"~/.claude/projects/x.jsonl",
		"/a/../b.jsonl",
		"/a/./b.jsonl",
		"/..",
		"/../etc/passwd",
		"/a//b.jsonl",
		"/a/b.jsonl/",
		"/a/b\x00.jsonl",
		"/a/b\n.jsonl",
		"/a/b\r.jsonl",
		"/a/\x1b[31m.jsonl",
		"/a/b\x7f.jsonl",
		"/a/\xff\xfe.jsonl",
		`/a\..\b.jsonl`,
		`/a/b\c.jsonl`,
		"/" + strings.Repeat("a", maxPathLen),
	}
	for _, p := range bad {
		if _, err := r.clean(p); err == nil {
			t.Errorf("%q accepted", p)
		}
	}
}

func TestWindowsLexicalRefusals(t *testing.T) {
	r := rules{windows: true}
	ok := map[string]string{
		`C:\Users\me\.claude\projects\-x\abc.jsonl`: `C:\Users\me\.claude\projects\-x\abc.jsonl`,
		`C:/Users/me/.claude/projects/abc.jsonl`:    `C:\Users\me\.claude\projects\abc.jsonl`,
		`c:\users\me\x.jsonl`:                       `c:\users\me\x.jsonl`,
		`C:\a b\x.y.jsonl`:                          `C:\a b\x.y.jsonl`,
		`C:\console\x.jsonl`:                        `C:\console\x.jsonl`,
		`C:\COM10\x.jsonl`:                          `C:\COM10\x.jsonl`,
	}
	for in, want := range ok {
		if got, err := r.clean(in); err != nil || got != want {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
	bad := []string{
		`\\server\share\x.jsonl`,       // UNC
		`//server/share/x.jsonl`,       // UNC with slashes
		`\\?\C:\Users\x.jsonl`,         // long-path prefix skips normalisation
		`\\.\C:\x.jsonl`,               // device namespace
		`\\.\pipe\x.jsonl`,             // named pipe
		`\\?\UNC\server\share\x.jsonl`, // UNC long form
		`C:x.jsonl`,                    // drive-relative
		`\Users\x.jsonl`,               // rooted, no drive
		`/Users/x.jsonl`,               // the same with a slash
		`x.jsonl`,                      // relative
		`1:\x.jsonl`,                   // not a drive letter
		`C:\a\..\b.jsonl`,              // traversal
		`C:\a\.\b.jsonl`,               // dot
		`C:\a\...\b.jsonl`,             // dots only
		`C:\a\\b.jsonl`,                // doubled separator
		`C:\a\b.jsonl\`,                // trailing separator
		`C:\a\b.jsonl:secret`,          // alternate data stream
		`C:\a\b.jsonl::$DATA`,          // the default stream named
		`C:\a\b.jsonl.`,                // trailing dot, stripped by Windows
		`C:\a\b.jsonl `,                // trailing space, stripped by Windows
		`C:\a.\b.jsonl`,                // a folder with a trailing dot
		`C:\a\*.jsonl`,                 // wildcard
		`C:\a\?.jsonl`,                 // wildcard
		`C:\a\"b".jsonl`,               // quote
		`C:\a\<b>.jsonl`,               // redirection characters
		`C:\a\b|c.jsonl`,               // pipe
		`C:\a\CON.jsonl`,               // device names, any extension
		`C:\a\con.jsonl`,               // without case
		`C:\a\NUL`,                     // bare
		`C:\a\nul .jsonl`,              // trailing space before the dot
		`C:\a\AUX.x.jsonl`,             // several extensions
		`C:\a\PRN.jsonl`,               // printer
		`C:\a\COM1.jsonl`,              // serial ports
		`C:\a\com9.jsonl`,              //
		`C:\a\LPT1.jsonl`,              // parallel ports
		`C:\a\COM¹.jsonl`,              // superscript digits
		`C:\a\CONIN$.jsonl`,            // console input
		`C:\a\CONOUT$`,                 // console output
		`C:\NUL\x.jsonl`,               // a device as a folder
		"C:\\a\\b\x00.jsonl",           // NUL
		"C:\\a\\b\t.jsonl",             // control character
	}
	for _, p := range bad {
		if _, err := r.clean(p); err == nil {
			t.Errorf("%q accepted", p)
		}
	}
}

func TestWithin(t *testing.T) {
	u, w := rules{}, rules{windows: true}
	cases := []struct {
		r       rules
		p, root string
		rel     string
		in      bool
	}{
		{u, "/r/projects/x.jsonl", "/r/projects", "x.jsonl", true},
		{u, "/r/projects/a/x.jsonl", "/r/projects/", "a/x.jsonl", true},
		{u, "/r/projects", "/r/projects", "", true},
		{u, "/r/projects-evil/x.jsonl", "/r/projects", "", false},
		{u, "/r/projectsx.jsonl", "/r/projects", "", false},
		{u, "/r/x.jsonl", "/r/projects", "", false},
		{u, "/R/projects/x.jsonl", "/r/projects", "", false}, // Unix is case-sensitive
		{w, `C:\Users\Me\.claude\projects\x.jsonl`, `c:\users\me\.claude\projects`, `x.jsonl`, true},
		{w, `C:\Users\Me\.claude\projects-evil\x.jsonl`, `C:\Users\Me\.claude\projects`, "", false},
		{w, `D:\Users\Me\.claude\projects\x.jsonl`, `C:\Users\Me\.claude\projects`, "", false},
	}
	for _, c := range cases {
		rel, in := c.r.within(c.p, c.root)
		if rel != c.rel || in != c.in {
			t.Errorf("within(%q, %q) = %q %v", c.p, c.root, rel, in)
		}
	}
}

func TestTranscriptNames(t *testing.T) {
	u := rules{}
	for p, want := range map[string]bool{
		"/a/x.jsonl":           true,
		"/a/.jsonl":            false,
		"/a/x.json":            false,
		"/a/x.JSONL":           false,
		"/a/x.jsonl.txt":       false,
		"/a/x.jsonl.bak":       false,
		"/a.jsonl/x":           false,
		"/a/x.jsonl (deleted)": false,
	} {
		if got := isTranscriptName(p, u); got != want {
			t.Errorf("%q: %v", p, got)
		}
	}
	if !isTranscriptName(`C:\a\x.jsonl`, rules{windows: true}) {
		t.Error("windows name")
	}
}

func TestNormalizeWindowsFinal(t *testing.T) {
	for in, want := range map[string]string{
		`\\?\C:\Users\x.jsonl`:      `C:\Users\x.jsonl`,
		`\\?\UNC\srv\share\x.jsonl`: `\\srv\share\x.jsonl`,
		`C:\x`:                      `C:\x`,
	} {
		if got := normalizeWindowsFinal(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func TestKind(t *testing.T) {
	for err, want := range map[error]string{
		ErrForbidden: "forbidden", ErrNotFound: "not_found", ErrGone: "gone",
		ErrBadOffset: "bad_offset", ErrTooLarge: "too_large", ErrClosed: "closed",
		ErrLimit: "limit", os.ErrPermission: "io",
	} {
		if got := Kind(err); got != want {
			t.Errorf("%v: %q", err, got)
		}
	}
}

// attack is a path an attacker names, with what it must give.
func expectRefused(t *testing.T, s *Service, p string, want error) {
	t.Helper()
	if err := s.Check(p); !errors.Is(err, want) {
		t.Errorf("check %q: %v, want %v", p, err, want)
	}
	if _, err := s.Open(OpenOptions{Path: p}); !errors.Is(err, want) {
		t.Errorf("open %q: %v, want %v", p, err, want)
	}
	if _, err := s.ReadRange(p, 0, 10); !errors.Is(err, want) {
		t.Errorf("read %q: %v, want %v", p, err, want)
	}
}

const secret = "SECRET outside the roots\n"

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks: %v", err)
	}
}

func TestPathCheckOnTheFileSystem(t *testing.T) {
	e := newEnv(t)
	sec := filepath.Join(e.outside, "s.jsonl")
	os.WriteFile(sec, []byte(secret), 0o600)
	os.WriteFile(filepath.Join(e.outside, "s.txt"), []byte(secret), 0o600)
	p := filepath.Join(e.root, "p")
	good := e.file("good.jsonl", "ok\n")
	os.WriteFile(filepath.Join(p, "notes.txt"), []byte("x\n"), 0o600)
	os.WriteFile(filepath.Join(p, "x.json"), []byte("x\n"), 0o600)
	os.WriteFile(filepath.Join(p, "x.JSONL"), []byte("x\n"), 0o600)
	os.Mkdir(filepath.Join(p, "dir.jsonl"), 0o700)
	// Prefix sibling of the root.
	os.MkdirAll(e.root+"-evil", 0o700)
	os.WriteFile(filepath.Join(e.root+"-evil", "x.jsonl"), []byte(secret), 0o600)

	if err := e.s.Check(good); err != nil {
		t.Fatalf("good file refused: %v", err)
	}
	refused := map[string]error{
		sec:           ErrForbidden, // absolute, outside
		"/etc/passwd": ErrForbidden,
		filepath.Join(e.root, "..", "outside", "s.jsonl"): ErrForbidden, // joined: Clean removes "..", so: outside
		e.root + "/../outside/s.jsonl":                    ErrForbidden, // raw ".."
		e.root + "/p/../../outside/s.jsonl":               ErrForbidden,
		e.root + "-evil/x.jsonl":                          ErrForbidden,
		e.root:                                            ErrForbidden, // the root itself is no file
		filepath.Join(p, "notes.txt"):                     ErrForbidden,
		filepath.Join(p, "x.json"):                        ErrForbidden,
		filepath.Join(p, "x.JSONL"):                       ErrForbidden,
		filepath.Join(p, "dir.jsonl"):                     ErrForbidden, // a folder
		filepath.Join(p, "missing.jsonl"):                 ErrNotFound,
		filepath.Join(p, "nodir", "x.jsonl"):              ErrNotFound,
		filepath.Join(p, "good.jsonl", "x.jsonl"):         ErrNotFound,  // a file as a folder
		"p/good.jsonl":                                    ErrForbidden, // relative
	}
	if runtime.GOOS != "windows" {
		refused["/dev/null"] = ErrForbidden
		refused["/dev/zero.jsonl"] = ErrForbidden
		refused["/proc/self/fd/0"] = ErrForbidden
	}
	for path, want := range refused {
		expectRefused(t, e.s, path, want)
	}
}

func TestSymlinksOutOfTheRootsAreRefused(t *testing.T) {
	e := newEnv(t)
	sec := filepath.Join(e.outside, "s.jsonl")
	os.WriteFile(sec, []byte(secret), 0o600)
	p := filepath.Join(e.root, "p")

	// A file symlink, absolute and relative, to a file outside.
	symlink(t, sec, filepath.Join(p, "abs.jsonl"))
	symlink(t, "../../outside/s.jsonl", filepath.Join(p, "rel.jsonl"))
	// A folder symlink in the root to a folder outside.
	symlink(t, e.outside, filepath.Join(p, "absdir"))
	symlink(t, "../../outside", filepath.Join(p, "reldir"))
	// A chain: in-root link to an in-root link that leaves.
	symlink(t, "rel.jsonl", filepath.Join(p, "chain.jsonl"))
	// A link to a device and to /proc.
	symlink(t, "/dev/zero", filepath.Join(p, "zero.jsonl"))
	symlink(t, "/proc/self/environ", filepath.Join(p, "env.jsonl"))
	// A loop.
	symlink(t, "loop2.jsonl", filepath.Join(p, "loop1.jsonl"))
	symlink(t, "loop1.jsonl", filepath.Join(p, "loop2.jsonl"))
	// The link points at an in-root name that is not a transcript.
	os.WriteFile(filepath.Join(p, "notes.txt"), []byte("notes\n"), 0o600)
	symlink(t, "notes.txt", filepath.Join(p, "notes.jsonl"))

	for _, name := range []string{"abs.jsonl", "rel.jsonl", "absdir/s.jsonl", "reldir/s.jsonl", "chain.jsonl", "zero.jsonl", "env.jsonl", "loop1.jsonl"} {
		expectRefused(t, e.s, filepath.Join(p, name), ErrForbidden)
	}
	if _, err := e.s.List(filepath.Join(p, "absdir")); !errors.Is(err, ErrForbidden) {
		t.Errorf("list through a folder link: %v", err)
	}
	if _, err := e.s.List(filepath.Join(p, "reldir")); !errors.Is(err, ErrForbidden) {
		t.Errorf("list through a relative folder link: %v", err)
	}
	// The handle's own path ends in .txt: refused on every platform, since
	// each names the handle (F_GETPATH on macOS) or refuses everything.
	expectRefused(t, e.s, filepath.Join(p, "notes.jsonl"), ErrForbidden)
	// The same for a file in a folder beside it, as an agent's memory is.
	os.MkdirAll(filepath.Join(p, "memory"), 0o700)
	os.WriteFile(filepath.Join(p, "memory", "MEMORY.md"), []byte("SECRET-MEMORY\n"), 0o600)
	symlink(t, "memory/MEMORY.md", filepath.Join(p, "x.jsonl"))
	expectRefused(t, e.s, filepath.Join(p, "x.jsonl"), ErrForbidden)
}

// A platform or a handle with no final path fails closed: os.Root alone lets
// a ".jsonl" symlink to another file in the same root through.
func TestNoFinalPathFailsClosed(t *testing.T) {
	e := newEnv(t)
	good := e.file("good.jsonl", "ok\n")
	if err := e.s.Check(good); err != nil {
		t.Fatalf("good file refused: %v", err)
	}
	old := finalPath
	finalPath = func(*os.File) (string, error) { return "", errors.New("no path here") }
	t.Cleanup(func() { finalPath = old })
	expectRefused(t, e.s, good, ErrForbidden)
	if _, err := e.s.List(filepath.Join(e.root, "p")); !errors.Is(err, ErrForbidden) {
		t.Fatalf("list without a final path: %v", err)
	}
}

// A hard link is not a path: a name inside a root can be the very file of a
// key outside it. A regular file with more than one link is refused at every
// open, whichever of its names is asked for.
func TestHardLinksAreRefused(t *testing.T) {
	e := newEnv(t)
	sec := filepath.Join(e.outside, "id_ed25519")
	os.WriteFile(sec, []byte("PRIVATE KEY\n"), 0o600)
	link := filepath.Join(e.root, "p", "k.jsonl")
	if err := os.Link(sec, link); err != nil {
		t.Skipf("hard links: %v", err)
	}
	expectRefused(t, e.s, link, ErrForbidden)
	if _, err := e.s.Open(OpenOptions{Path: link}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("open of a hard link to a file outside: %v", err)
	}

	// A followed transcript that gains a second name is refused from then on.
	p := e.file("t.jsonl", "a\n")
	tl := e.open(OpenOptions{Path: p})
	drain(t, tl, 4096)
	pg, err := e.s.ReadRange(p, 0, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Link(p, filepath.Join(e.outside, "copy")); err != nil {
		t.Fatal(err)
	}
	appendTo(t, p, "b\n")
	if _, _, err := tl.Next(make([]byte, 4096)); !errors.Is(err, ErrForbidden) {
		t.Fatalf("next on a file with two links: %v", err)
	}
	if _, err := pg.Next(make([]byte, 4096)); !errors.Is(err, ErrForbidden) {
		t.Fatalf("page on a file with two links: %v", err)
	}
	if _, err := tl.Before(2, 0); !errors.Is(err, ErrForbidden) {
		t.Fatalf("before on a file with two links: %v", err)
	}
	// The second name gone, it is served again.
	os.Remove(filepath.Join(e.outside, "copy"))
	if cs := drain(t, tl, 4096); joined(cs) != "b\n" {
		t.Fatalf("after unlink: %q", joined(cs))
	}
}

func TestSymlinksInsideTheRootsAreFollowed(t *testing.T) {
	e := newEnv(t)
	good := e.file("good.jsonl", "ok\n")
	p := filepath.Join(e.root, "p")
	symlink(t, "good.jsonl", filepath.Join(p, "alias.jsonl"))
	os.Mkdir(filepath.Join(e.root, "q"), 0o700)
	symlink(t, "../p", filepath.Join(e.root, "q", "up"))
	for _, path := range []string{filepath.Join(p, "alias.jsonl"), filepath.Join(e.root, "q", "up", "good.jsonl"), good} {
		if err := e.s.Check(path); err != nil {
			t.Errorf("%s: %v", path, err)
		}
	}
	// Absolute links are refused even inside (os.Root's rule).
	symlink(t, good, filepath.Join(p, "absalias.jsonl"))
	expectRefused(t, e.s, filepath.Join(p, "absalias.jsonl"), ErrForbidden)
}

func TestRootThatIsASymlink(t *testing.T) {
	base, _ := filepath.EvalSymlinks(t.TempDir())
	real := filepath.Join(base, "dotfiles", "claude", "projects")
	os.MkdirAll(filepath.Join(real, "p"), 0o700)
	os.WriteFile(filepath.Join(real, "p", "s.jsonl"), []byte("a\n"), 0o600)
	link := filepath.Join(base, ".claude")
	symlink(t, filepath.Join(base, "dotfiles", "claude"), link)
	s, err := New(Config{Roots: []string{filepath.Join(link, "projects")}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, p := range []string{filepath.Join(link, "projects", "p", "s.jsonl"), filepath.Join(real, "p", "s.jsonl")} {
		if err := s.Check(p); err != nil {
			t.Errorf("%s: %v", p, err)
		}
	}
	if err := s.Check(filepath.Join(base, "dotfiles", "claude", "other.jsonl")); !errors.Is(err, ErrForbidden) {
		t.Errorf("beside the real root: %v", err)
	}
}

func TestNoRootsRefusesEverything(t *testing.T) {
	s, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	expectRefused(t, s, "/etc/passwd", ErrForbidden)
	if _, err := New(Config{Roots: []string{"relative"}}); err == nil {
		t.Fatal("relative root accepted")
	}
}

// The second check on its own: a handle on a file outside the root fails
// verifyFinal whatever opened it.
func TestVerifyFinalRefusesAHandleOutside(t *testing.T) {
	e := newEnv(t)
	sec := filepath.Join(e.outside, "s.jsonl")
	os.WriteFile(sec, []byte(secret), 0o600)
	f, err := os.Open(sec)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := verifyFinal(f, e.root, fileKind, hostRules); !errors.Is(err, ErrForbidden) {
		t.Fatalf("outside handle passed: %v", err)
	}
	g, _ := os.Open(e.file("in.jsonl", "a\n"))
	defer g.Close()
	if err := verifyFinal(g, e.root, fileKind, hostRules); err != nil {
		t.Fatalf("inside handle refused: %v", err)
	}
	// Deleted after the open: the handle's path is no transcript any more.
	os.Remove(filepath.Join(e.root, "p", "in.jsonl"))
	if runtime.GOOS == "linux" {
		if err := verifyFinal(g, e.root, fileKind, hostRules); !errors.Is(err, ErrForbidden) {
			t.Fatalf("deleted file passed: %v", err)
		}
	}
}

// A folder on the path is swapped for a symlink out of the root, back and
// forth, while the file is read as fast as possible. Not one read may return
// a byte of the file outside.
func TestSymlinkSwapRaceNeverLeaks(t *testing.T) {
	e := newEnv(t)
	os.MkdirAll(filepath.Join(e.outside, "d"), 0o700)
	os.WriteFile(filepath.Join(e.outside, "d", "s.jsonl"), []byte(secret), 0o600)
	dir := filepath.Join(e.root, "p", "d")
	real := filepath.Join(e.root, "p", "real")
	os.Mkdir(real, 0o700)
	os.WriteFile(filepath.Join(real, "s.jsonl"), []byte("inside\n"), 0o600)
	asLink := filepath.Join(e.root, "p", "asLink")
	asDir := filepath.Join(e.root, "p", "asDir")
	symlink(t, filepath.Join(e.outside, "d"), asLink)
	if err := os.Rename(real, asDir); err != nil {
		t.Fatal(err)
	}
	// Start as the real folder.
	os.Rename(asDir, dir)
	target := filepath.Join(dir, "s.jsonl")

	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		linkNext := true
		for {
			select {
			case <-stop:
				return
			default:
			}
			// rename(2) swaps atomically: dir is always one or the other.
			if linkNext {
				os.Rename(dir, asDir)
				os.Rename(asLink, dir)
			} else {
				os.Rename(dir, asLink)
				os.Rename(asDir, dir)
			}
			linkNext = !linkNext
		}
	}()
	var served, refused atomic.Int64
	deadline := time.Now().Add(700 * time.Millisecond)
	buf := make([]byte, 64)
	for time.Now().Before(deadline) {
		tl, err := e.s.Open(OpenOptions{Path: target})
		if err != nil {
			refused.Add(1)
			continue
		}
		c, ok, err := tl.Next(buf)
		if err == nil && ok {
			if strings.Contains(string(c.Data), "SECRET") {
				t.Fatal("served a file outside the roots")
			}
			served.Add(1)
		}
		tl.Close()
		if pg, err := e.s.ReadRange(target, 0, 64); err == nil {
			if c, err := pg.Next(buf); err == nil && strings.Contains(string(c.Data), "SECRET") {
				t.Fatal("read range served a file outside the roots")
			}
		}
	}
	close(stop)
	wg.Wait()
	t.Logf("served %d, refused %d", served.Load(), refused.Load())
	if served.Load() == 0 {
		t.Log("the race never landed on the real folder; the test proved less")
	}
}
