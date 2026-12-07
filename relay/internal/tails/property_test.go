package tails

import (
	"bytes"
	"io"
	"math/rand/v2"
	"os"
	"strings"
	"testing"
)

// randomPiece makes bytes a writer might append: whole lines of varied length
// (empty, CRLF, longer than a chunk), sometimes a piece of a line.
func randomPiece(r *rand.Rand) string {
	var b strings.Builder
	for range r.IntN(5) + 1 {
		switch r.IntN(10) {
		case 0:
			b.WriteString("\n")
		case 1:
			b.WriteString("x\r\n")
		case 2:
			b.WriteString(strings.Repeat("L", r.IntN(70000)))
		case 3:
			b.WriteString(strings.Repeat("p", r.IntN(40))) // no newline
		default:
			b.WriteString(strings.Repeat("a", r.IntN(3000)) + "\n")
		}
	}
	return b.String()
}

// runStream appends random pieces and drains the tail between them with
// random chunk sizes, then checks the stream of chunks is the file's
// complete lines, byte for byte, never split outside Cont, never repeating
// or skipping, with Line right. It pages back from the start of the window
// and checks the pages make up what came before.
func runStream(t *testing.T, seed uint64, window int64) {
	r := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	e := newEnv(t)
	p := e.file("f.jsonl", randomPiece(r))
	tl := e.open(OpenOptions{Path: p, Window: window, Partial: r.IntN(2) == 0})
	var got []byte
	var start int64 = -1
	epoch := ""
	var chunks []Chunk
	for step := range 12 {
		if step > 0 {
			appendTo(t, p, randomPiece(r))
		}
		buf := make([]byte, 1+r.IntN(40000))
		for _, c := range drain(t, tl, len(buf)) {
			if c.Partial {
				continue
			}
			if c.Restart {
				// The one restart a growing file gives: its first line
				// completes, so its epoch stops being empty.
				if start >= 0 && (len(got) > 0 || epoch != "") {
					t.Fatalf("seed %d: restart on a file that only grew", seed)
				}
				start, epoch = c.Start, c.Epoch
			} else if c.Start != start+int64(len(got)) {
				t.Fatalf("seed %d: chunk at %d, expected %d", seed, c.Start, start+int64(len(got)))
			}
			got = append(got, c.Data...)
			chunks = append(chunks, c)
		}
	}
	content, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	complete := bytes.LastIndexByte(content, '\n') + 1
	if !bytes.Equal(got, content[start:complete]) {
		t.Fatalf("seed %d: stream %d bytes from %d, file has %d complete", seed, len(got), start, complete)
	}
	checkChunks(t, string(content), chunks)
	if start > 0 && content[start-1] != '\n' {
		t.Fatalf("seed %d: window starts inside a line", seed)
	}
	// Page back to 0 with random page sizes.
	before := start
	var back []byte
	for before > 0 {
		pg, err := tl.Before(before, int64(1+r.IntN(200000)))
		if err != nil {
			t.Fatalf("seed %d: before %d: %v", seed, before, err)
		}
		var page []Chunk
		buf := make([]byte, 1+r.IntN(40000))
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
		checkChunks(t, string(content), page)
		var b []byte
		for _, c := range page {
			b = append(b, c.Data...)
		}
		if page[len(page)-1].End != before {
			t.Fatalf("seed %d: page ends at %d, not %d", seed, page[len(page)-1].End, before)
		}
		back = append(b, back...)
		before = page[0].Start
	}
	if !bytes.Equal(back, content[:start]) {
		t.Fatalf("seed %d: pages do not make the start of the file", seed)
	}
}

func TestStreamProperty(t *testing.T) {
	n := uint64(40)
	if testing.Short() {
		n = 8
	}
	for seed := range n {
		runStream(t, seed, int64(MinWindow)<<(seed%8))
	}
}

func FuzzStream(f *testing.F) {
	f.Add(uint64(1), int64(4096))
	f.Add(uint64(7), int64(1<<20))
	f.Fuzz(func(t *testing.T, seed uint64, window int64) {
		runStream(t, seed, window)
	})
}

// The index against counting by hand, for every offset, across block
// boundaries, after growth in random steps.
func TestIndexLocateProperty(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	var content []byte
	var ix index
	for range 30 {
		content = append(content, randomPiece(r)...)
		if err := ix.extend(bytes.NewReader(content), int64(len(content))); err != nil {
			t.Fatal(err)
		}
		if want := int64(bytes.LastIndexByte(content, '\n') + 1); ix.complete != want {
			t.Fatalf("complete %d, want %d", ix.complete, want)
		}
		if want := int64(bytes.Count(content, nl)); ix.lines != want {
			t.Fatalf("lines %d, want %d", ix.lines, want)
		}
	}
	rd := bytes.NewReader(content)
	for x := int64(0); x <= int64(len(content)); x += 1 + int64(r.IntN(97)) {
		start, line, err := ix.locate(rd, x)
		if err != nil {
			t.Fatal(err)
		}
		wantStart := int64(bytes.LastIndexByte(content[:x], '\n') + 1)
		wantLine := int64(bytes.Count(content[:wantStart], nl))
		if start != wantStart || line != wantLine {
			t.Fatalf("locate %d = %d,%d want %d,%d", x, start, line, wantStart, wantLine)
		}
	}
	for _, k := range []int64{blockSize - 1, blockSize, blockSize + 1, 3 * blockSize} {
		if k > int64(len(content)) {
			continue
		}
		start, _, _ := ix.locate(rd, k)
		if want := int64(bytes.LastIndexByte(content[:k], '\n') + 1); start != want {
			t.Fatalf("boundary %d: %d want %d", k, start, want)
		}
	}
}
