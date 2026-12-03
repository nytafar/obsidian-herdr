package tails

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The service holds no more than MaxTails tails, whoever asks: the session
// has its own limit per socket, this is the package's backstop.
func TestMaxTails(t *testing.T) {
	e := newEnv(t)
	s, err := New(Config{Roots: []string{e.root}, MaxTails: 3})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := e.file("t.jsonl", "a\n")
	var open []*Tail
	for range 3 {
		tl, err := s.Open(OpenOptions{Path: p})
		if err != nil {
			t.Fatal(err)
		}
		open = append(open, tl)
	}
	_, err = s.Open(OpenOptions{Path: p})
	if !errors.Is(err, ErrLimit) || Kind(err) != "limit" {
		t.Fatalf("fourth tail: %v (%s), want limit", err, Kind(err))
	}
	open[0].Close()
	tl, err := s.Open(OpenOptions{Path: p})
	if err != nil {
		t.Fatalf("after a close: %v", err)
	}
	tl.Close()

	// The default holds too.
	d, _ := New(Config{Roots: []string{e.root}})
	defer d.Close()
	for range DefaultMaxTails {
		if _, err := d.Open(OpenOptions{Path: p}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := d.Open(OpenOptions{Path: p}); !errors.Is(err, ErrLimit) {
		t.Fatalf("over the default: %v", err)
	}
}

// holdReads makes every read wait in afterRead until release is closed, and
// counts how many wait at once.
func holdReads(t *testing.T) (release chan struct{}, inFlight, peak *atomic.Int64) {
	release = make(chan struct{})
	inFlight, peak = new(atomic.Int64), new(atomic.Int64)
	old := afterRead
	afterRead = func() {
		n := inFlight.Add(1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		<-release
		inFlight.Add(-1)
	}
	t.Cleanup(func() { afterRead = old })
	return release, inFlight, peak
}

// No more than MaxConcurrent file operations run at once, and a Next that
// waits for its turn gives up when its tail is closed.
func TestConcurrentWorkIsBounded(t *testing.T) {
	e := newEnv(t)
	s, err := New(Config{Roots: []string{e.root}, MaxConcurrent: 2})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := e.file("t.jsonl", "a\nb\n")
	release, inFlight, peak := holdReads(t)

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			pg, err := s.ReadRange(p, 0, 4)
			if err != nil {
				t.Error(err)
				return
			}
			if _, err := pg.Next(make([]byte, 16)); err != nil {
				t.Error(err)
			}
		}()
	}
	deadline := time.Now().Add(2 * time.Second)
	for inFlight.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	if n := peak.Load(); n != 2 {
		t.Fatalf("%d reads at once, want 2", n)
	}
	close(release)
	wg.Wait()
	if n := peak.Load(); n > 2 {
		t.Fatalf("%d reads at once, want at most 2", n)
	}
}

// A Next waiting for a slot gives up when its tail closes, and Close does not
// wait for the slot.
func TestCloseDoesNotWaitForASlot(t *testing.T) {
	e := newEnv(t)
	s, err := New(Config{Roots: []string{e.root}, MaxConcurrent: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := e.file("t.jsonl", "a\nb\n")
	tl, err := s.Open(OpenOptions{Path: p})
	if err != nil {
		t.Fatal(err)
	}
	release, inFlight, _ := holdReads(t)
	defer close(release)
	// Take the one slot with a read held in afterRead.
	go func() {
		if pg, err := s.ReadRange(p, 0, 2); err == nil {
			pg.Next(make([]byte, 16))
		}
	}()
	for inFlight.Load() < 1 {
		time.Sleep(time.Millisecond)
	}
	next := make(chan error, 1)
	go func() { _, _, err := tl.Next(make([]byte, 64)); next <- err }()
	time.Sleep(20 * time.Millisecond)
	closed := make(chan struct{})
	go func() { tl.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("Close waited for a Next that waits for a slot")
	}
	if err := <-next; !errors.Is(err, ErrClosed) {
		t.Fatalf("waiting Next: %v, want closed", err)
	}
}
