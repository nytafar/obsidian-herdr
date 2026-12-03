//go:build unix

package tails

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func cpuTime() time.Duration {
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// The real watcher, idle, following 10 files at the default 50 ms for two
// seconds per iteration: the process's CPU time over wall time.
func BenchmarkIdleWatch10(b *testing.B) {
	base, _ := filepath.EvalSymlinks(b.TempDir())
	s, _ := New(Config{Roots: []string{base}})
	defer s.Close()
	for i := range 10 {
		p := filepath.Join(base, fmt.Sprintf("w%d.jsonl", i))
		os.WriteFile(p, []byte("a\n"), 0o600)
		tl, err := s.Open(OpenOptions{Path: p})
		if err != nil {
			b.Fatal(err)
		}
		defer tl.Close()
		tl.Next(make([]byte, 64))
	}
	var cpu, wall time.Duration
	for b.Loop() {
		c0, w0 := cpuTime(), time.Now()
		time.Sleep(2 * time.Second)
		cpu += cpuTime() - c0
		wall += time.Since(w0)
	}
	b.ReportMetric(float64(cpu)/float64(wall)*100, "%core")
}
