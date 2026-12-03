package tails

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type env struct {
	t       *testing.T
	base    string
	root    string
	outside string
	s       *Service
}

func newEnv(t *testing.T) *env {
	t.Helper()
	base := t.TempDir()
	// The temp dir may itself sit under a symlink (macOS /var); use the
	// resolved spelling so final-path checks compare like with like.
	base, err := filepath.EvalSymlinks(base)
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, base: base, root: filepath.Join(base, "projects"), outside: filepath.Join(base, "outside")}
	for _, d := range []string{e.root, e.outside, filepath.Join(e.root, "p")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	e.s, err = New(Config{Roots: []string{e.root}, Poll: 5 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { e.s.Close() })
	return e
}

// file writes a transcript under the root and returns its path.
func (e *env) file(name, content string) string {
	e.t.Helper()
	p := filepath.Join(e.root, "p", name)
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		e.t.Fatal(err)
	}
	return p
}

func appendTo(t *testing.T, p, s string) {
	t.Helper()
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(s); err != nil {
		t.Fatal(err)
	}
	f.Close()
}

func (e *env) open(o OpenOptions) *Tail {
	e.t.Helper()
	tl, err := e.s.Open(o)
	if err != nil {
		e.t.Fatalf("open %s: %v", o.Path, err)
	}
	e.t.Cleanup(func() { tl.Close() })
	return tl
}

// drain calls Next with a buffer of size n until it has nothing.
func drain(t *testing.T, tl *Tail, n int) []Chunk {
	t.Helper()
	var out []Chunk
	buf := make([]byte, n)
	for i := 0; ; i++ {
		c, ok, err := tl.Next(buf)
		if err != nil {
			t.Fatalf("next: %v", err)
		}
		if !ok {
			return out
		}
		c.Data = append([]byte(nil), c.Data...)
		out = append(out, c)
		if i > 100000 {
			t.Fatal("next never ends")
		}
	}
}

func joined(cs []Chunk) string {
	var b strings.Builder
	for _, c := range cs {
		if !c.Partial {
			b.Write(c.Data)
		}
	}
	return b.String()
}

func epochString(s string) string {
	b := []byte(s)
	if i := bytes.IndexByte(b, '\n'); i >= 0 && i < epochPrefix {
		b = b[:i+1]
	} else if len(b) >= epochPrefix {
		b = b[:epochPrefix]
	} else {
		return ""
	}
	sum := sha256.Sum256(b)
	return base64.RawURLEncoding.EncodeToString(sum[:])[:22]
}

// checkChunks holds the invariants every stream of chunks must: contiguous,
// whole lines unless Cont, Line the line that holds Start, Data the file's
// bytes.
func checkChunks(t *testing.T, content string, cs []Chunk) {
	t.Helper()
	for i, c := range cs {
		if c.Partial {
			continue
		}
		if int64(len(c.Data)) != c.End-c.Start {
			t.Fatalf("chunk %d: %d bytes for %d..%d", i, len(c.Data), c.Start, c.End)
		}
		if string(c.Data) != content[c.Start:c.End] {
			t.Fatalf("chunk %d: bytes differ from the file at %d", i, c.Start)
		}
		if want := int64(strings.Count(content[:c.Start], "\n")); c.Line != want {
			t.Fatalf("chunk %d: line %d, want %d", i, c.Line, want)
		}
		if !c.Cont && c.End > c.Start && content[c.End-1] != '\n' {
			t.Fatalf("chunk %d: ends inside a line without cont", i)
		}
		if c.Cont && c.End == c.Start {
			t.Fatalf("chunk %d: empty cont", i)
		}
		if i > 0 && !cs[i-1].Partial && cs[i-1].End != c.Start && !c.Restart {
			t.Fatalf("chunk %d starts at %d, previous ended at %d", i, c.Start, cs[i-1].End)
		}
	}
}

func TestOpenWithoutCursorSendsWholeSmallFile(t *testing.T) {
	e := newEnv(t)
	content := "a\nbb\nccc\n"
	p := e.file("s.jsonl", content)
	cs := drain(t, e.open(OpenOptions{Path: p}), 32<<10)
	if len(cs) != 1 {
		t.Fatalf("%d chunks", len(cs))
	}
	c := cs[0]
	if !c.Restart || !c.EOF || c.Cont || c.Start != 0 || c.End != 9 || c.Line != 0 || string(c.Data) != content {
		t.Fatalf("chunk %+v", c)
	}
	if c.Epoch != epochString(content) || c.Epoch == "" || len(c.Epoch) != 22 {
		t.Fatalf("epoch %q", c.Epoch)
	}
}

func TestCursorContinues(t *testing.T) {
	e := newEnv(t)
	content := "first\nsecond\nthird\n"
	p := e.file("s.jsonl", content)
	ep := epochString(content)
	cs := drain(t, e.open(OpenOptions{Path: p, HasCursor: true, Epoch: ep, Offset: 6}), 32<<10)
	if len(cs) != 1 || cs[0].Restart || cs[0].Start != 6 || cs[0].Line != 1 || string(cs[0].Data) != "second\nthird\n" || !cs[0].EOF {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestCursorAtEndIsConfirmed(t *testing.T) {
	e := newEnv(t)
	content := "first\nsecond\n"
	p := e.file("s.jsonl", content)
	tl := e.open(OpenOptions{Path: p, HasCursor: true, Epoch: epochString(content), Offset: int64(len(content))})
	cs := drain(t, tl, 1024)
	if len(cs) != 1 || cs[0].Restart || cs[0].Start != 13 || cs[0].End != 13 || !cs[0].EOF || cs[0].Line != 2 {
		t.Fatalf("chunks %+v", cs)
	}
	if ep, off := tl.Cursor(); ep != epochString(content) || off != 13 {
		t.Fatalf("cursor %q %d", ep, off)
	}
}

func TestCursorThatDoesNotFitRestarts(t *testing.T) {
	e := newEnv(t)
	content := "first\nsecond\nthird\n"
	p := e.file("s.jsonl", content)
	ep := epochString(content)
	cases := map[string]OpenOptions{
		"other epoch":         {Epoch: "AAAAAAAAAAAAAAAAAAAAAA", Offset: 6},
		"empty epoch":         {Epoch: "", Offset: 6},
		"not a line start":    {Epoch: ep, Offset: 7},
		"past the end":        {Epoch: ep, Offset: 100},
		"negative":            {Epoch: ep, Offset: -1},
		"inside partial line": {Epoch: ep, Offset: int64(len(content)) + 1},
	}
	for name, o := range cases {
		t.Run(name, func(t *testing.T) {
			o.Path, o.HasCursor = p, true
			cs := drain(t, e.open(o), 1024)
			if len(cs) != 1 || !cs[0].Restart || cs[0].Start != 0 || string(cs[0].Data) != content {
				t.Fatalf("chunks %+v", cs)
			}
		})
	}
}

func TestCursorFarBehindRestartsWithWindow(t *testing.T) {
	e := newEnv(t)
	line := strings.Repeat("x", 99) + "\n"
	content := strings.Repeat(line, 1000) // 100,000 bytes
	p := e.file("s.jsonl", content)
	cs := drain(t, e.open(OpenOptions{Path: p, HasCursor: true, Epoch: epochString(content), Offset: 100, Window: 8192}), 32<<10)
	checkChunks(t, content, cs)
	if !cs[0].Restart || cs[0].Start != 100000-8200 || cs[0].Line != 918 || joined(cs) != content[100000-8200:] {
		t.Fatalf("first %+v", cs[0])
	}
}

func TestWindowStartsAtALineStart(t *testing.T) {
	e := newEnv(t)
	var b strings.Builder
	for i := range 2000 {
		fmt.Fprintf(&b, "{\"n\":%d,\"pad\":%q}\n", i, strings.Repeat("y", i%300))
	}
	content := b.String()
	p := e.file("s.jsonl", content)
	cs := drain(t, e.open(OpenOptions{Path: p, Window: 64 << 10}), 32<<10)
	checkChunks(t, content, cs)
	start := cs[0].Start
	if start != 0 && content[start-1] != '\n' {
		t.Fatal("window does not start at a line start")
	}
	if int64(len(content))-start < 64<<10 {
		t.Fatalf("window holds %d bytes", int64(len(content))-start)
	}
	if prev := strings.LastIndexByte(content[:start-1], '\n'); int64(len(content))-int64(prev+1) <= 64<<10 {
		t.Fatal("window moved back further than one line")
	}
	if !cs[len(cs)-1].EOF || cs[len(cs)-1].End != int64(len(content)) {
		t.Fatal("no eof at the end")
	}
}

func TestLineLongerThanWindowComesWholeInChunks(t *testing.T) {
	e := newEnv(t)
	big := "{\"big\":\"" + strings.Repeat("z", 1<<20) + "\"}\n" // over 1 MiB
	content := "head\n" + big + "tail\n"
	p := e.file("s.jsonl", content)
	cs := drain(t, e.open(OpenOptions{Path: p, Window: 8 << 10}), 32<<10)
	checkChunks(t, content, cs)
	if cs[0].Start != 5 || cs[0].Line != 1 || !cs[0].Cont {
		t.Fatalf("first %+v", cs[0])
	}
	if joined(cs) != big+"tail\n" {
		t.Fatal("big line not whole")
	}
	for _, c := range cs[:len(cs)-1] {
		if c.Line != 1 && c.Start < 5+int64(len(big)) {
			t.Fatalf("a piece of the big line says line %d", c.Line)
		}
	}
}

func TestPartialLineIsNotDelivered(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "one\ntw")
	tl := e.open(OpenOptions{Path: p})
	cs := drain(t, tl, 1024)
	if joined(cs) != "one\n" || cs[0].End != 4 {
		t.Fatalf("chunks %+v", cs)
	}
	appendTo(t, p, "o")
	if cs := drain(t, tl, 1024); len(cs) != 0 {
		t.Fatalf("partial growth sent %+v", cs)
	}
	appendTo(t, p, "\nthr")
	cs = drain(t, tl, 1024)
	if joined(cs) != "two\n" || cs[0].Start != 4 || cs[0].Line != 1 || cs[0].Restart {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestPartialOption(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "one\ntw")
	tl := e.open(OpenOptions{Path: p, Partial: true})
	cs := drain(t, tl, 1024)
	if len(cs) != 2 || cs[0].Partial || !cs[1].Partial || string(cs[1].Data) != "tw" || cs[1].Start != 4 || cs[1].Line != 1 {
		t.Fatalf("chunks %+v", cs)
	}
	if cs := drain(t, tl, 1024); len(cs) != 0 {
		t.Fatalf("unchanged partial sent again: %+v", cs)
	}
	appendTo(t, p, "o")
	cs = drain(t, tl, 1024)
	if len(cs) != 1 || string(cs[0].Data) != "two" {
		t.Fatalf("chunks %+v", cs)
	}
	appendTo(t, p, "\n")
	cs = drain(t, tl, 1024)
	if len(cs) != 2 || string(cs[0].Data) != "two\n" || !cs[1].Partial || len(cs[1].Data) != 0 || cs[1].Start != 8 {
		t.Fatalf("completion should send the line then clear the partial: %+v", cs)
	}
	if _, off := tl.Cursor(); off != 8 {
		t.Fatalf("cursor %d", off)
	}
	// Capped at PartialMax: no more partials once it is full.
	appendTo(t, p, strings.Repeat("p", PartialMax+10))
	cs = drain(t, tl, 32<<10)
	if len(cs) != 1 || len(cs[0].Data) != PartialMax {
		t.Fatalf("chunks %d", len(cs))
	}
	appendTo(t, p, "more")
	if cs := drain(t, tl, 32<<10); len(cs) != 0 {
		t.Fatal("a full partial was sent again")
	}
}

func TestBlankLinesAndCRLF(t *testing.T) {
	e := newEnv(t)
	content := "\n\r\n{\"a\":1}\r\n\n\nlast\r\n"
	p := e.file("s.jsonl", content)
	cs := drain(t, e.open(OpenOptions{Path: p}), 4)
	checkChunks(t, content, cs)
	if joined(cs) != content {
		t.Fatalf("got %q", joined(cs))
	}
	// Continue from after the blank lines: line numbers count them.
	cs = drain(t, e.open(OpenOptions{Path: p, HasCursor: true, Epoch: epochString(content), Offset: 3}), 1024)
	if cs[0].Line != 2 || string(cs[0].Data) != content[3:] {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestLinesOverOneMiB(t *testing.T) {
	e := newEnv(t)
	var b strings.Builder
	for i := range 30 {
		if i%7 == 3 {
			fmt.Fprintf(&b, "{\"i\":%d,\"img\":%q}\n", i, strings.Repeat("Q", (1<<20)+i*1000))
		} else {
			fmt.Fprintf(&b, "{\"i\":%d}\n", i)
		}
	}
	content := b.String()
	p := e.file("s.jsonl", content)
	tl := e.open(OpenOptions{Path: p, Window: MaxWindow})
	cs := drain(t, tl, 32<<10)
	checkChunks(t, content, cs)
	if !strings.HasSuffix(content, joined(cs)) || cs[len(cs)-1].End != int64(len(content)) {
		t.Fatal("window is not a suffix")
	}
	// Page back to the start and check the whole file comes together.
	got := joined(cs)
	before := cs[0].Start
	for before > 0 {
		pg, err := tl.Before(before, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		var page []Chunk
		buf := make([]byte, 32<<10)
		for {
			c, err := pg.Next(buf)
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			c.Data = append([]byte(nil), c.Data...)
			page = append(page, c)
		}
		checkChunks(t, content, page)
		if page[len(page)-1].End != before || !page[len(page)-1].EOF {
			t.Fatal("page does not end at before")
		}
		got = joined(page) + got
		before = page[0].Start
	}
	if got != content {
		t.Fatal("pages and window do not make the file")
	}
}

func TestTruncationRestarts(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\nb\nc\n")
	tl := e.open(OpenOptions{Path: p})
	drain(t, tl, 1024)
	if err := os.Truncate(p, 2); err != nil {
		t.Fatal(err)
	}
	cs := drain(t, tl, 1024)
	if len(cs) != 1 || !cs[0].Restart || cs[0].Start != 0 || string(cs[0].Data) != "a\n" {
		t.Fatalf("chunks %+v", cs)
	}
	// Truncated and written again past the old end, first line changed.
	if err := os.WriteFile(p, []byte("X\nlonger than before\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cs = drain(t, tl, 1024)
	if len(cs) != 1 || !cs[0].Restart || string(cs[0].Data) != "X\nlonger than before\n" || cs[0].Epoch != epochString("X\n") {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestReplacementRestarts(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\nb\n")
	tl := e.open(OpenOptions{Path: p})
	first := drain(t, tl, 1024)
	tmp := filepath.Join(e.root, "p", "new.tmp")
	if err := os.WriteFile(tmp, []byte("other\nfile\nlonger\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, p); err != nil {
		t.Fatal(err)
	}
	cs := drain(t, tl, 1024)
	if len(cs) != 1 || !cs[0].Restart || cs[0].Epoch == first[0].Epoch || string(cs[0].Data) != "other\nfile\nlonger\n" {
		t.Fatalf("chunks %+v", cs)
	}
}

// The epoch names a file by its first line only: a file replaced by one with
// the same first line, in which the cursor is still a line start, is
// continued. This is the spec's rule; recorded here so a change is seen.
func TestReplacementWithSameFirstLineContinues(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "head\nb\n")
	tl := e.open(OpenOptions{Path: p})
	drain(t, tl, 1024)
	tmp := filepath.Join(e.root, "p", "new.tmp")
	os.WriteFile(tmp, []byte("head\nb\nc\n"), 0o600)
	os.Rename(tmp, p)
	cs := drain(t, tl, 1024)
	if len(cs) != 1 || cs[0].Restart || string(cs[0].Data) != "c\n" || cs[0].Line != 2 {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestTruncatedAndRewrittenDuringReadIsNotServed(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "old first\nold second\n")
	tl := e.open(OpenOptions{Path: p})
	done := false
	afterRead = func() {
		if !done {
			done = true
			if err := os.WriteFile(p, []byte("new first\nnew second line\n"), 0o600); err != nil {
				t.Error(err)
			}
		}
	}
	defer func() { afterRead = func() {} }()
	cs := drain(t, tl, 1024)
	if len(cs) != 1 || !cs[0].Restart || string(cs[0].Data) != "new first\nnew second line\n" || cs[0].Epoch != epochString("new first\n") {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestTruncatedDuringReadIsNotServed(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\nb\n")
	tl := e.open(OpenOptions{Path: p})
	drain(t, tl, 1024)
	appendTo(t, p, "c\nd\n")
	done := false
	afterRead = func() {
		if !done {
			done = true
			os.Truncate(p, 4)
		}
	}
	defer func() { afterRead = func() {} }()
	cs := drain(t, tl, 1024)
	// The appended bytes vanished during the read: nothing past byte 4 is
	// sent, and the tail goes on from 4 (same epoch, still a line start).
	for _, c := range cs {
		if c.End > 4 {
			t.Fatalf("served truncated bytes: %+v", c)
		}
	}
	if _, off := tl.Cursor(); off != 4 {
		t.Fatalf("cursor %d", off)
	}
}

func TestAppendDuringRead(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\nb\n")
	tl := e.open(OpenOptions{Path: p})
	n := 0
	afterRead = func() {
		n++
		if n < 4 {
			appendTo(t, p, fmt.Sprintf("x%d\n", n))
		}
	}
	defer func() { afterRead = func() {} }()
	cs := drain(t, tl, 1024)
	afterRead = func() {}
	content, _ := os.ReadFile(p)
	checkChunks(t, string(content), cs)
	if joined(cs) != string(content) {
		t.Fatalf("got %q want %q", joined(cs), content)
	}
}

func waitReady(t *testing.T, tl *Tail, d time.Duration) bool {
	t.Helper()
	select {
	case <-tl.Ready():
		return true
	case <-time.After(d):
		return false
	}
}

func TestAppendSignalsReadyAndSlowReaderDoesNotBlock(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\n")
	slow := e.open(OpenOptions{Path: p}) // never drained, never waited on
	_ = slow
	fast := e.open(OpenOptions{Path: p})
	if !waitReady(t, fast, time.Second) {
		t.Fatal("no ready after open")
	}
	drain(t, fast, 1024)
	for i := range 5 {
		appendTo(t, p, fmt.Sprintf("line %d\n", i))
		if !waitReady(t, fast, 2*time.Second) {
			t.Fatalf("no ready after append %d", i)
		}
		cs := drain(t, fast, 1024)
		if joined(cs) != fmt.Sprintf("line %d\n", i) {
			t.Fatalf("append %d: %q", i, joined(cs))
		}
	}
}

func TestPauseAndResume(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\n")
	tl := e.open(OpenOptions{Path: p})
	<-tl.Ready()
	drain(t, tl, 1024)
	tl.Pause()
	appendTo(t, p, "b\n")
	if waitReady(t, tl, 100*time.Millisecond) {
		t.Fatal("paused tail signalled")
	}
	if cs := drain(t, tl, 1024); len(cs) != 0 {
		t.Fatal("paused tail sent")
	}
	tl.Resume()
	if !waitReady(t, tl, time.Second) {
		t.Fatal("resume did not signal")
	}
	if cs := drain(t, tl, 1024); joined(cs) != "b\n" {
		t.Fatalf("after resume %q", joined(cs))
	}
}

// readyLoop runs the loop the package doc shows and reports when it ends.
func readyLoop(tl *Tail) <-chan struct{} {
	ended := make(chan struct{})
	go func() {
		buf := make([]byte, 4096)
		for range tl.Ready() {
			for {
				_, ok, err := tl.Next(buf)
				if err != nil || !ok {
					break
				}
			}
		}
		close(ended)
	}()
	return ended
}

// Close ends the documented "for range t.Ready()" loop: Ready is closed.
func TestCloseEndsTheReadyLoop(t *testing.T) {
	e := newEnv(t)
	p := e.file("r.jsonl", "a\n")
	tl, err := e.s.Open(OpenOptions{Path: p})
	if err != nil {
		t.Fatal(err)
	}
	ended := readyLoop(tl)
	time.Sleep(30 * time.Millisecond)
	tl.Close()
	select {
	case <-ended:
	case <-time.After(time.Second):
		t.Fatal("the Ready loop still runs after Tail.Close")
	}
	// Closing again, and the watcher afterwards, must not panic on the
	// closed channel.
	tl.Close()
	appendTo(t, p, "b\n")
	time.Sleep(20 * time.Millisecond)

	// The service's Close ends the loops of tails still open.
	tl2, err := e.s.Open(OpenOptions{Path: p})
	if err != nil {
		t.Fatal(err)
	}
	ended = readyLoop(tl2)
	time.Sleep(30 * time.Millisecond)
	e.s.Close()
	select {
	case <-ended:
	case <-time.After(time.Second):
		t.Fatal("the Ready loop still runs after Service.Close")
	}
	tl2.Close()
}

// Ready may be signalled from any goroutine while the tail closes.
func TestCloseRacesSignals(t *testing.T) {
	e := newEnv(t)
	p := e.file("r.jsonl", "a\n")
	for range 50 {
		tl, err := e.s.Open(OpenOptions{Path: p})
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() {
			for range 100 {
				tl.signal()
			}
			close(done)
		}()
		tl.Close()
		<-done
	}
}

func TestServiceCloseEndsTails(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\n")
	tl := e.open(OpenOptions{Path: p})
	<-tl.Ready()
	e.s.Close()
	if !waitReady(t, tl, time.Second) {
		t.Fatal("close did not signal")
	}
	if _, _, err := tl.Next(make([]byte, 10)); !errors.Is(err, ErrClosed) {
		t.Fatalf("next after close: %v", err)
	}
	if _, err := e.s.Open(OpenOptions{Path: p}); !errors.Is(err, ErrClosed) {
		t.Fatalf("open after close: %v", err)
	}
	if err := e.s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := tl.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestBeforeErrors(t *testing.T) {
	e := newEnv(t)
	content := "a\nbb\nccc\n"
	p := e.file("s.jsonl", content)
	tl := e.open(OpenOptions{Path: p})
	if _, err := tl.Before(5, 0); !errors.Is(err, ErrGone) {
		t.Fatalf("before an answer: %v", err)
	}
	drain(t, tl, 1024)
	for _, b := range []int64{1, 3, 100, -1} {
		if _, err := tl.Before(b, 0); !errors.Is(err, ErrBadOffset) {
			t.Fatalf("before %d: %v", b, err)
		}
	}
	pg, err := tl.Before(0, 0)
	if err != nil {
		t.Fatal(err)
	}
	c, err := pg.Next(make([]byte, 10))
	if err != nil || !c.EOF || c.Start != 0 || c.End != 0 {
		t.Fatalf("empty page %+v %v", c, err)
	}
	if _, err := pg.Next(make([]byte, 10)); err != io.EOF {
		t.Fatal(err)
	}
	pg, err = tl.Before(5, 1)
	if err != nil {
		t.Fatal(err)
	}
	c, _ = pg.Next(make([]byte, 10))
	if c.Start != 2 || c.Line != 1 || string(c.Data) != "bb\n" {
		t.Fatalf("page %+v", c)
	}
	// The file is replaced while a page is being read.
	pg, _ = tl.Before(9, 9)
	os.WriteFile(p, []byte("other\n"), 0o600)
	if _, err := pg.Next(make([]byte, 4)); !errors.Is(err, ErrGone) {
		t.Fatalf("page after replace: %v", err)
	}
	if _, err := tl.Before(5, 0); !errors.Is(err, ErrGone) {
		t.Fatalf("before after replace: %v", err)
	}
}

func TestReadRange(t *testing.T) {
	e := newEnv(t)
	content := "0123456789\nabcdef\n"
	p := e.file("s.jsonl", content)
	pg, err := e.s.ReadRange(p, 3, 10)
	if err != nil {
		t.Fatal(err)
	}
	var got []byte
	buf := make([]byte, 4)
	for {
		c, err := pg.Next(buf)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if int64(len(got))+3 != c.Start {
			t.Fatal("not contiguous")
		}
		got = append(got, c.Data...)
	}
	if string(got) != content[3:13] {
		t.Fatalf("got %q", got)
	}
	pg, _ = e.s.ReadRange(p, 15, 100)
	if s, end := pg.Range(); s != 15 || end != int64(len(content)) {
		t.Fatalf("range %d %d", s, end)
	}
	pg, _ = e.s.ReadRange(p, 1000, 10)
	if c, err := pg.Next(buf); err != nil || !c.EOF || len(c.Data) != 0 {
		t.Fatalf("past the end %+v %v", c, err)
	}
	if _, err := e.s.ReadRange(p, 0, MaxRead+1); !errors.Is(err, ErrTooLarge) || Kind(err) != "too_large" {
		t.Fatalf("too large: %v", err)
	}
	if _, err := e.s.ReadRange(p, -1, 1); !errors.Is(err, ErrBadOffset) {
		t.Fatalf("negative: %v", err)
	}
	pg, _ = e.s.ReadRange(p, 0, 18)
	pg.Next(buf)
	os.WriteFile(p, []byte("replaced\n0123456789\n"), 0o600)
	if _, err := pg.Next(buf); !errors.Is(err, ErrGone) {
		t.Fatalf("read after replace: %v", err)
	}
}

func TestList(t *testing.T) {
	e := newEnv(t)
	e.file("b.jsonl", "12345\n")
	e.file("a.jsonl", "1\n")
	os.Mkdir(filepath.Join(e.root, "p", "subagents"), 0o700)
	got, err := e.s.List(filepath.Join(e.root, "p"))
	if err != nil {
		t.Fatal(err)
	}
	want := []Entry{{"a.jsonl", false, 2}, {"b.jsonl", false, 6}, {"subagents", true, 0}}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got %v", got)
	}
	if got, err := e.s.List(e.root); err != nil || len(got) != 1 || got[0].Name != "p" {
		t.Fatalf("root: %v %v", got, err)
	}
	if _, err := e.s.List(filepath.Join(e.root, "nope")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing: %v", err)
	}
	if _, err := e.s.List(filepath.Join(e.root, "p", "a.jsonl")); !errors.Is(err, ErrForbidden) {
		t.Fatalf("file as folder: %v", err)
	}
}

func TestEpoch(t *testing.T) {
	cases := map[string]string{
		"":                                     "",
		"no newline":                           "",
		"x\n":                                  epochString("x\n"),
		"x\nmore\n":                            epochString("x\n"),
		"\n":                                   epochString("\n"),
		strings.Repeat("L", 5000):              epochString(strings.Repeat("L", 4096)),
		strings.Repeat("L", 4095) + "\n":       epochString(strings.Repeat("L", 4095) + "\n"),
		strings.Repeat("L", 4096) + "\nnext\n": epochString(strings.Repeat("L", 4096)),
	}
	for in, want := range cases {
		got, err := epochOf(strings.NewReader(in), int64(len(in)))
		if err != nil || got != want {
			t.Fatalf("epoch of %.20q: %q %v, want %q", in, got, err, want)
		}
	}
	// A 4096-byte first line plus its newline is longer than the prefix.
	in := strings.Repeat("L", 4095) + "\n"
	if got, _ := epochOf(strings.NewReader(in), int64(len(in))); len(got) != 22 {
		t.Fatal(got)
	}
}

func TestEmptyFileThenFirstLine(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "")
	tl := e.open(OpenOptions{Path: p})
	cs := drain(t, tl, 1024)
	if len(cs) != 1 || !cs[0].Restart || cs[0].Epoch != "" || !cs[0].EOF || cs[0].End != 0 {
		t.Fatalf("chunks %+v", cs)
	}
	appendTo(t, p, "first\n")
	cs = drain(t, tl, 1024)
	if len(cs) != 1 || !cs[0].Restart || cs[0].Epoch != epochString("first\n") || string(cs[0].Data) != "first\n" {
		t.Fatalf("chunks %+v", cs)
	}
}

func TestIndexMemoryIsBounded(t *testing.T) {
	e := newEnv(t)
	for i := range 100 {
		p := e.file(fmt.Sprintf("f%03d.jsonl", i), "a\n")
		tl, err := e.s.Open(OpenOptions{Path: p})
		if err != nil {
			t.Fatal(err)
		}
		drain(t, tl, 64)
		tl.Close()
	}
	e.s.mu.Lock()
	n, idle := len(e.s.entries), e.s.idle.Len()
	e.s.mu.Unlock()
	if n != DefaultMaxFiles || idle != DefaultMaxFiles {
		t.Fatalf("%d entries, %d idle", n, idle)
	}
	// A file of blank lines: the index is per 16 KiB, not per line.
	p := e.file("blank.jsonl", strings.Repeat("\n", 4<<20))
	tl := e.open(OpenOptions{Path: p})
	drain(t, tl, 32<<10)
	if m := tl.e.ix.memory(); m > 8<<10 {
		t.Fatalf("index of 4M blank lines takes %d bytes", m)
	}
}

func TestWatcherSleepsWithNothingFollowed(t *testing.T) {
	e := newEnv(t)
	p := e.file("s.jsonl", "a\n")
	tl := e.open(OpenOptions{Path: p})
	tl.Close()
	e.s.mu.Lock()
	n := len(e.s.watch)
	e.s.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d paths still watched", n)
	}
}
