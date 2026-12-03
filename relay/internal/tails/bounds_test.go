package tails

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"testing"
	"time"
)

// sparse makes a transcript of the given size under the root without writing
// it (a hole, where the file system allows).
func (e *env) sparse(name string, size int64) string {
	e.t.Helper()
	p := e.file(name, "")
	if err := os.Truncate(p, size); err != nil {
		e.t.Skipf("truncate: %v", err)
	}
	return p
}

// A file over the size limit is not scanned: the tail answers too_large at
// once and builds no index.
func TestFileOverMaxFileSizeIsTooLarge(t *testing.T) {
	e := newEnv(t)
	s, err := New(Config{Roots: []string{e.root}, MaxFileSize: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := e.sparse("big.jsonl", 1<<20+1)
	tl, err := s.Open(OpenOptions{Path: p})
	if err != nil {
		t.Fatal(err)
	}
	defer tl.Close()
	_, _, err = tl.Next(make([]byte, 4096))
	if !errors.Is(err, ErrTooLarge) || Kind(err) != "too_large" {
		t.Fatalf("next: %v (%s), want too_large", err, Kind(err))
	}
	if _, err := tl.Before(0, 0); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("before: %v", err)
	}
	if m := tl.e.ix.memory(); m != 0 {
		t.Fatalf("index of a refused file: %d bytes", m)
	}
	// At the limit it is served.
	q := e.sparse("edge.jsonl", 1<<20)
	tq, err := s.Open(OpenOptions{Path: q})
	if err != nil {
		t.Fatal(err)
	}
	defer tq.Close()
	if _, _, err := tq.Next(make([]byte, 4096)); err != nil {
		t.Fatalf("at the limit: %v", err)
	}
}

// The default limit, against a planted sparse file of 16 GiB: answered at
// once rather than after a scan of minutes and an index of 16 MiB.
func TestSparseFileUnderTheDefaults(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("NTFS allocates a file extended without the sparse flag")
	}
	e := newEnv(t)
	p := e.sparse("sparse.jsonl", 16<<30)
	tl := e.open(OpenOptions{Path: p})
	start := time.Now()
	_, _, err := tl.Next(make([]byte, 4096))
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("next: %v", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("refusing took %v", d)
	}
	if m := tl.e.ix.memory(); m != 0 {
		t.Fatalf("index of a refused file: %d bytes", m)
	}
}

// checkCharges holds the accounting: the total is the sum of the entries'
// charges, each charge is what its index takes, and the total is in budget.
func checkCharges(t *testing.T, s *Service) int64 {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	var sum int64
	for _, e := range s.entries {
		sum += e.charged
	}
	if sum != s.ixBytes {
		t.Fatalf("charged %d in all, entries %d", s.ixBytes, sum)
	}
	if s.ixBytes > s.maxIndex {
		t.Fatalf("indexes take %d, budget %d", s.ixBytes, s.maxIndex)
	}
	return s.ixBytes
}

// All indexes together stay in MaxIndexBytes: idle ones are dropped to make
// room, and when followed ones fill it, growing another is ErrLimit.
func TestIndexBytesAreBounded(t *testing.T) {
	e := newEnv(t)
	// Each 2 MiB file takes 128 marks, 2 KiB; the budget holds two.
	s, err := New(Config{Roots: []string{e.root}, MaxIndexBytes: 4 << 10})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var paths []string
	for i := range 4 {
		paths = append(paths, e.sparse(fmt.Sprintf("f%d.jsonl", i), 2<<20))
	}
	buf := make([]byte, 32<<10)
	follow := func(p string) (*Tail, error) {
		tl, err := s.Open(OpenOptions{Path: p})
		if err != nil {
			t.Fatal(err)
		}
		_, _, err = tl.Next(buf)
		return tl, err
	}
	a, err := follow(paths[0])
	if err != nil {
		t.Fatal(err)
	}
	if got := checkCharges(t, s); got != 2<<10 {
		t.Fatalf("one index: %d", got)
	}
	a.Close() // idle now
	b, err := follow(paths[1])
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	c, err := follow(paths[2])
	if err != nil {
		t.Fatalf("an idle index should have made room: %v", err)
	}
	defer c.Close()
	if got := checkCharges(t, s); got != 4<<10 {
		t.Fatalf("two followed: %d", got)
	}
	s.mu.Lock()
	_, kept := s.entries[a.path]
	s.mu.Unlock()
	if kept {
		t.Fatal("the idle index was not dropped")
	}
	d, err := follow(paths[3])
	defer d.Close()
	if !errors.Is(err, ErrLimit) {
		t.Fatalf("third followed index: %v, want limit", err)
	}
	checkCharges(t, s)
	// A followed file that is truncated gives its index back.
	if err := os.Truncate(paths[1], 0); err != nil {
		t.Fatal(err)
	}
	if _, _, err := b.Next(buf); err != nil {
		t.Fatal(err)
	}
	if got := checkCharges(t, s); got != 2<<10 {
		t.Fatalf("after truncation: %d", got)
	}
	if _, _, err := d.Next(buf); err != nil {
		t.Fatalf("with room again: %v", err)
	}
}

// slowScan makes every read of a scan take a while, so a scan of a few MiB
// lasts long enough to be interrupted.
func slowScan(t *testing.T) {
	old := betweenReads
	betweenReads = func() { time.Sleep(10 * time.Millisecond) }
	t.Cleanup(func() { betweenReads = old })
}

// Closing a tail stops its scan between reads: Close does not wait for the
// whole file, and the scanned part is kept for the next reader.
func TestCloseStopsAScan(t *testing.T) {
	e := newEnv(t)
	p := e.sparse("scan.jsonl", 32<<20) // 128 reads of 256 KiB: over a second
	slowScan(t)
	tl, err := e.s.Open(OpenOptions{Path: p})
	if err != nil {
		t.Fatal(err)
	}
	next := make(chan error, 1)
	go func() { _, _, err := tl.Next(make([]byte, 4096)); next <- err }()
	time.Sleep(60 * time.Millisecond)
	start := time.Now()
	tl.Close()
	if d := time.Since(start); d > 300*time.Millisecond {
		t.Fatalf("Close waited %v for a scan", d)
	}
	if err := <-next; !errors.Is(err, ErrClosed) {
		t.Fatalf("next during close: %v", err)
	}
	scanned := tl.e.ix.scanned
	if scanned == 0 || scanned >= 32<<20 {
		t.Fatalf("scanned %d", scanned)
	}

	// A second tail on the same file waits for the entry while a scan
	// runs, and its own Close ends that wait.
	t1, _ := e.s.Open(OpenOptions{Path: p})
	t2, _ := e.s.Open(OpenOptions{Path: p})
	first := make(chan error, 1)
	go func() { _, _, err := t1.Next(make([]byte, 4096)); first <- err }()
	time.Sleep(30 * time.Millisecond)
	go func() { _, _, err := t2.Next(make([]byte, 4096)); next <- err }()
	time.Sleep(30 * time.Millisecond)
	start = time.Now()
	t2.Close()
	if d := time.Since(start); d > 300*time.Millisecond {
		t.Fatalf("Close of a waiting tail took %v", d)
	}
	if err := <-next; !errors.Is(err, ErrClosed) {
		t.Fatalf("waiting next: %v", err)
	}

	// Service.Close stops the scan as well.
	start = time.Now()
	e.s.Close()
	if err := <-first; !errors.Is(err, ErrClosed) {
		t.Fatalf("scan during the service's close: %v", err)
	}
	t1.Close()
	if d := time.Since(start); d > 300*time.Millisecond {
		t.Fatalf("closing the service took %v", d)
	}
}
