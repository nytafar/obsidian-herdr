package tails

import (
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// emptyReady drops a signal that is waiting, if any.
func emptyReady(tl *Tail) {
	select {
	case <-tl.Ready():
	default:
	}
}

// The watcher stats a followed file through its root: when the file is
// replaced by a symlink out of the root, a change to the file outside does
// not wake the tail (the stat does not follow the link).
func TestWatcherDoesNotFollowASymlinkOutOfTheRoot(t *testing.T) {
	e := newEnv(t)
	p := e.file("w.jsonl", "a\n")
	tl := e.open(OpenOptions{Path: p})
	<-tl.Ready()
	drain(t, tl, 4096)
	outsideFile := filepath.Join(e.outside, "watched")
	os.WriteFile(outsideFile, []byte("x"), 0o600)
	os.Remove(p)
	symlink(t, outsideFile, p)
	// Let the watcher settle on the swap.
	time.Sleep(50 * time.Millisecond)
	emptyReady(tl)
	if _, _, err := tl.Next(make([]byte, 4096)); !errors.Is(err, ErrForbidden) {
		t.Fatalf("next after swap: %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	emptyReady(tl)
	// Now only the file outside changes.
	os.WriteFile(outsideFile, []byte("xyz-grown"), 0o600)
	if waitReady(t, tl, 300*time.Millisecond) {
		t.Fatal("the watcher signalled a change to a file outside the root")
	}
	// And a change inside the root still wakes it.
	os.Remove(p)
	os.WriteFile(p, []byte("b\n"), 0o600)
	if !waitReady(t, tl, 2*time.Second) {
		t.Fatal("no signal for the file put back")
	}
}

// No stat runs while the service's lock is held: not the first one when a
// path is followed, not the watcher's.
func TestWatcherStatsWithoutTheServiceLock(t *testing.T) {
	e := newEnv(t)
	var calls, locked atomic.Int64
	old := rootStat
	rootStat = func(r *os.Root, rel string) (os.FileInfo, error) {
		calls.Add(1)
		// Another goroutine (the watcher) may hold the lock for a moment;
		// held by the caller, it stays held for the whole wait.
		free := false
		for range 50 {
			if e.s.mu.TryLock() {
				e.s.mu.Unlock()
				free = true
				break
			}
			time.Sleep(time.Millisecond)
		}
		if !free {
			locked.Add(1)
		}
		return r.Stat(rel)
	}
	t.Cleanup(func() { rootStat = old })
	for _, name := range []string{"a.jsonl", "b.jsonl"} {
		tl := e.open(OpenOptions{Path: e.file(name, "a\n")})
		tl.Pause()
		tl.Resume()
	}
	time.Sleep(30 * time.Millisecond)
	if calls.Load() == 0 {
		t.Fatal("rootStat was never called")
	}
	if n := locked.Load(); n > 0 {
		t.Fatalf("%d stats ran under the service lock", n)
	}
}
