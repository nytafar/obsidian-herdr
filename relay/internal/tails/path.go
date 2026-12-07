package tails

import (
	"errors"
	"path"
	"strings"
	"unicode/utf8"
)

// maxPathLen bounds a path a phone may name. Real transcript paths are a few
// hundred bytes.
const maxPathLen = 4096

// rules are the lexical path rules of one platform. They are a value, not
// build tags, so the Windows rules are tested on every platform.
type rules struct {
	windows bool
}

// sep is the platform's path separator.
func (r rules) sep() string {
	if r.windows {
		return `\`
	}
	return "/"
}

// errLexical is the reason a path is refused before the file system is
// touched. It is always reported as ErrForbidden.
var errLexical = errors.New("path refused")

// clean checks a path a phone named and returns it in the platform's one
// spelling, or errLexical. It never touches the file system.
//
// Both platforms: not empty, at most maxPathLen bytes, valid UTF-8, no control
// characters, absolute, already clean (no ".", "..", doubled or trailing
// separators). Unix: no backslash (legal in a name, never in a transcript
// path, and a Windows-style traversal on a Windows-minded check). Windows:
// "/" is read as "\", the path must be "X:\..." with a drive letter (no UNC,
// no "\\?\" or "\\.\" device paths, no drive-relative "C:x", no rooted "\x"),
// no ":" after the drive (alternate data streams), no wildcard or quoting
// characters, no component ending in "." or " " (Windows strips them, so the
// name checked would not be the name opened), and no reserved device name
// (CON, NUL, COM1, ...) in any component.
func (r rules) clean(p string) (string, error) {
	if p == "" || len(p) > maxPathLen || !utf8.ValidString(p) {
		return "", errLexical
	}
	for i := 0; i < len(p); i++ {
		if c := p[i]; c < 0x20 || c == 0x7f {
			return "", errLexical
		}
	}
	if !r.windows {
		if p[0] != '/' || strings.ContainsRune(p, '\\') {
			return "", errLexical
		}
		if path.Clean(p) != p {
			return "", errLexical
		}
		for _, c := range strings.Split(p[1:], "/") {
			if c == "." || c == ".." {
				return "", errLexical
			}
		}
		return p, nil
	}
	p = strings.ReplaceAll(p, "/", `\`)
	if len(p) < 3 || !isDriveLetter(p[0]) || p[1] != ':' || p[2] != '\\' {
		return "", errLexical
	}
	if strings.ContainsAny(p[2:], `:*?"<>|`) {
		return "", errLexical
	}
	if p == p[:3] {
		return p, nil
	}
	for _, c := range strings.Split(p[3:], `\`) {
		if c == "" || strings.Trim(c, ".") == "" {
			// Empty: doubled or trailing separator. Only dots: ".", "..",
			// and "...", which Windows also reads as a parent.
			return "", errLexical
		}
		if last := c[len(c)-1]; last == '.' || last == ' ' {
			return "", errLexical
		}
		if isReservedWindowsName(c) {
			return "", errLexical
		}
	}
	return p, nil
}

func isDriveLetter(c byte) bool {
	return ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z')
}

// isReservedWindowsName reports whether a path component names a DOS device
// on Windows: the part before the first dot, with trailing spaces removed,
// compared without case. "CON.jsonl" and "nul .x" open the device.
func isReservedWindowsName(c string) bool {
	base := c
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	base = strings.TrimRight(base, " ")
	switch strings.ToUpper(base) {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$":
		return true
	}
	if len(base) >= 4 {
		up := strings.ToUpper(base[:3])
		if up == "COM" || up == "LPT" {
			// COM0-9, LPT0-9, and the superscript digits Windows also
			// accepts (¹ ² ³).
			switch base[3:] {
			case "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³":
				return true
			}
		}
	}
	return false
}

// within returns the part of p below root, without a leading separator, and
// whether p is root or lies below it. Both are clean in the platform's
// spelling. Windows compares without case.
func (r rules) within(p, root string) (string, bool) {
	root = strings.TrimSuffix(root, r.sep())
	if len(p) < len(root) {
		return "", false
	}
	head := p[:len(root)]
	if r.windows {
		if !strings.EqualFold(head, root) {
			return "", false
		}
	} else if head != root {
		return "", false
	}
	rest := p[len(root):]
	if rest == "" {
		return "", true
	}
	if !strings.HasPrefix(rest, r.sep()) {
		// "/x/projects-evil" is not under "/x/projects".
		return "", false
	}
	return rest[1:], true
}

// isTranscriptName reports whether a path names a transcript file: it ends in
// ".jsonl", exactly, with a name before it.
func isTranscriptName(p string, r rules) bool {
	name := p[strings.LastIndex(p, r.sep())+1:]
	return len(name) > len(".jsonl") && strings.HasSuffix(name, ".jsonl")
}
