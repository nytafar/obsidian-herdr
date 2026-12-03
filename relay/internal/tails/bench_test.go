package tails

import (
	"bufio"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var benchSizes = []int{1, 10, 50}

// synth writes a transcript of about mb megabytes: lines of 200 B to 6 KB
// (about 3 KB on average) and, every 8 MB, a line over 1 MB.
func synth(b *testing.B, dir string, mb int) string {
	b.Helper()
	p := filepath.Join(dir, fmt.Sprintf("s%d.jsonl", mb))
	f, err := os.Create(p)
	if err != nil {
		b.Fatal(err)
	}
	w := bufio.NewWriterSize(f, 1<<20)
	r := rand.New(rand.NewPCG(uint64(mb), 1))
	target := int64(mb) << 20
	var n, nextBig int64 = 0, 4 << 20
	for i := 0; n < target; i++ {
		pad := 200 + r.IntN(5800)
		if n >= nextBig {
			pad = (1 << 20) + r.IntN(1<<18)
			nextBig += 8 << 20
		}
		k, _ := fmt.Fprintf(w, "{\"type\":\"assistant\",\"n\":%d,\"text\":%q}\n", i, strings.Repeat("t", pad))
		n += int64(k)
	}
	w.Flush()
	f.Close()
	return p
}

type benchEnv struct {
	root  string
	paths map[int]string
}

func newBenchEnv(b *testing.B) *benchEnv {
	b.Helper()
	base, _ := filepath.EvalSymlinks(b.TempDir())
	root := filepath.Join(base, "projects")
	os.MkdirAll(root, 0o700)
	be := &benchEnv{root: root, paths: map[int]string{}}
	for _, mb := range benchSizes {
		be.paths[mb] = synth(b, root, mb)
	}
	return be
}

func (be *benchEnv) service(b *testing.B) *Service {
	s, err := New(Config{Roots: []string{be.root}})
	if err != nil {
		b.Fatal(err)
	}
	return s
}

func drainB(b *testing.B, tl *Tail, buf []byte) int64 {
	var n int64
	for {
		c, ok, err := tl.Next(buf)
		if err != nil {
			b.Fatal(err)
		}
		if !ok {
			return n
		}
		n += int64(len(c.Data))
	}
}

func drainPager(b *testing.B, pg *Pager, buf []byte) int64 {
	var n int64
	for {
		c, err := pg.Next(buf)
		if err != nil {
			return n
		}
		n += int64(len(c.Data))
	}
}

// The first index scan alone, page cache warm.
func BenchmarkFirstScan(b *testing.B) {
	be := newBenchEnv(b)
	for _, mb := range benchSizes {
		b.Run(fmt.Sprintf("%dMB", mb), func(b *testing.B) {
			f, _ := os.Open(be.paths[mb])
			defer f.Close()
			fi, _ := f.Stat()
			b.SetBytes(fi.Size())
			for b.Loop() {
				var ix index
				if err := ix.extend(f, fi.Size()); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// tail.open with no cursor on a file never seen: path check, scan, and the
// newest 256 KiB in 32 KiB chunks.
func BenchmarkOpenWindowFirst(b *testing.B) {
	be := newBenchEnv(b)
	buf := make([]byte, 32<<10)
	for _, mb := range benchSizes {
		b.Run(fmt.Sprintf("%dMB", mb), func(b *testing.B) {
			for b.Loop() {
				s := be.service(b)
				tl, err := s.Open(OpenOptions{Path: be.paths[mb]})
				if err != nil {
					b.Fatal(err)
				}
				drainB(b, tl, buf)
				s.Close()
			}
		})
	}
}

// The same with the file's index kept: a second phone, or a return.
func BenchmarkOpenWindowWarm(b *testing.B) {
	be := newBenchEnv(b)
	buf := make([]byte, 32<<10)
	for _, mb := range benchSizes {
		b.Run(fmt.Sprintf("%dMB", mb), func(b *testing.B) {
			s := be.service(b)
			defer s.Close()
			for b.Loop() {
				tl, err := s.Open(OpenOptions{Path: be.paths[mb]})
				if err != nil {
					b.Fatal(err)
				}
				drainB(b, tl, buf)
				tl.Close()
			}
		})
	}
}

// tail.open with a cursor 64 KiB behind the end, index kept.
func BenchmarkOpenAfterCursor(b *testing.B) {
	be := newBenchEnv(b)
	buf := make([]byte, 32<<10)
	for _, mb := range benchSizes {
		b.Run(fmt.Sprintf("%dMB", mb), func(b *testing.B) {
			s := be.service(b)
			defer s.Close()
			tl, _ := s.Open(OpenOptions{Path: be.paths[mb], Window: 64 << 10})
			c, _, _ := tl.Next(buf)
			ep, off := c.Epoch, c.Start
			tl.Close()
			for b.Loop() {
				tl, err := s.Open(OpenOptions{Path: be.paths[mb], HasCursor: true, Epoch: ep, Offset: off})
				if err != nil {
					b.Fatal(err)
				}
				drainB(b, tl, buf)
				tl.Close()
			}
		})
	}
}

// tail.before: 512 KiB back from the middle of the file.
func BenchmarkBeforePage(b *testing.B) {
	be := newBenchEnv(b)
	buf := make([]byte, 32<<10)
	for _, mb := range benchSizes {
		b.Run(fmt.Sprintf("%dMB", mb), func(b *testing.B) {
			s := be.service(b)
			defer s.Close()
			tl, _ := s.Open(OpenOptions{Path: be.paths[mb]})
			drainB(b, tl, buf)
			defer tl.Close()
			tl.e.lock(stopper{})
			mid, _, _ := tl.e.ix.locate(mustOpen(b, be.paths[mb]), tl.e.ix.complete/2)
			tl.e.unlock()
			for b.Loop() {
				pg, err := tl.Before(mid, 0)
				if err != nil {
					b.Fatal(err)
				}
				drainPager(b, pg, buf)
			}
		})
	}
}

func mustOpen(b *testing.B, p string) *os.File {
	f, err := os.Open(p)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { f.Close() })
	return f
}

// One appended 3 KB line read by a following tail.
func BenchmarkFollowAppend(b *testing.B) {
	be := newBenchEnv(b)
	buf := make([]byte, 32<<10)
	line := "{\"type\":\"user\",\"text\":\"" + strings.Repeat("u", 3000) + "\"}\n"
	for _, mb := range benchSizes {
		b.Run(fmt.Sprintf("%dMB", mb), func(b *testing.B) {
			p := filepath.Join(be.root, fmt.Sprintf("follow%d.jsonl", mb))
			data, _ := os.ReadFile(be.paths[mb])
			os.WriteFile(p, data, 0o600)
			s := be.service(b)
			defer s.Close()
			tl, _ := s.Open(OpenOptions{Path: p})
			drainB(b, tl, buf)
			f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
			defer f.Close()
			for b.Loop() {
				f.WriteString(line)
				if drainB(b, tl, buf) != int64(len(line)) {
					b.Fatal("append not read")
				}
			}
		})
	}
}

// One watcher round over 10 followed files: what the watcher spends every
// 50 ms.
func BenchmarkPollRound10(b *testing.B) {
	base, _ := filepath.EvalSymlinks(b.TempDir())
	s, _ := New(Config{Roots: []string{base}, Poll: time.Hour})
	defer s.Close()
	for i := range 10 {
		p := filepath.Join(base, fmt.Sprintf("w%d.jsonl", i))
		os.WriteFile(p, []byte("a\n"), 0o600)
		tl, err := s.Open(OpenOptions{Path: p})
		if err != nil {
			b.Fatal(err)
		}
		defer tl.Close()
	}
	for b.Loop() {
		s.pollOnce()
	}
	perRound := float64(b.Elapsed().Nanoseconds()) / float64(b.N)
	b.ReportMetric(perRound*float64(time.Second/DefaultPoll)/1e9*100, "%core@50ms")
}
