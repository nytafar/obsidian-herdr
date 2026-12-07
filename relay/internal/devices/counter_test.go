package devices

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func paired(t *testing.T, s *Store, b byte) Device {
	t.Helper()
	d, err := s.Pair(key(b), "p", "")
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestAcceptTSTakesEachValueOnce(t *testing.T) {
	s := Open(t.TempDir())
	d := paired(t, s, 1)
	if ok, high := s.AcceptTS(d, 100); !ok || high != 100 {
		t.Fatalf("first: %v %d", ok, high)
	}
	for _, ts := range []int64{100, 99, 0, -5} {
		if ok, high := s.AcceptTS(d, ts); ok || high != 100 {
			t.Fatalf("ts %d: %v %d", ts, ok, high)
		}
	}
	if ok, high := s.AcceptTS(d, 101); !ok || high != 101 {
		t.Fatalf("next: %v %d", ok, high)
	}
	// Another device has its own counter.
	if ok, _ := s.AcceptTS(paired(t, s, 2), 5); !ok {
		t.Fatal("a second device was held to the first one's counter")
	}
}

func TestCounterSurvivesARestartOnceFlushed(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	d := paired(t, s, 1)
	s.AcceptTS(d, 500)
	s.Seen(d.ID)
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}
	// A new process: nothing in memory, the device as the handshake reads it.
	s2 := Open(dir)
	d2, err := s2.Authorize(key(1))
	if err != nil || d2.LastTS != 500 || d2.LastSeen == nil {
		t.Fatalf("%v %+v", err, d2)
	}
	if ok, high := s2.AcceptTS(d2, 500); ok || high != 500 {
		t.Fatalf("the replay was accepted after a restart: %v %d", ok, high)
	}
	if ok, _ := s2.AcceptTS(d2, 501); !ok {
		t.Fatal("a fresh ts was refused after a restart")
	}
}

func TestSeenAndCounterAreWrittenLaterNotAtOnce(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	s.FlushAfter = 30 * time.Millisecond
	d := paired(t, s, 1)
	before, _ := os.ReadFile(filepath.Join(dir, FileName))
	s.Seen(d.ID)
	s.AcceptTS(d, 7)
	if now, _ := os.ReadFile(filepath.Join(dir, FileName)); string(now) != string(before) {
		t.Fatal("Seen wrote the file at once")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if g, _ := s.Get(d.ID); g.LastSeen != nil && g.LastTS == 7 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("nothing was written within 2 s")
}

func TestFlushSkipsADeviceThatIsGoneAndKeepsARevoke(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	a, b := paired(t, s, 1), paired(t, s, 2)
	s.Seen(a.ID)
	s.Seen("d_000000000000")
	s.AcceptTS(b, 9)
	if _, err := Open(dir).Revoke(b.ID); err != nil { // another process revokes meanwhile
		t.Fatal(err)
	}
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}
	if g, _ := s.Get(b.ID); !g.Revoked() || g.LastTS != 9 {
		t.Fatalf("the flush lost the revoke or the counter: %+v", g)
	}
	if list, _ := s.List(); len(list) != 2 {
		t.Fatalf("%d devices", len(list))
	}
}

func TestZeroCounterIsNotWritten(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	paired(t, s, 1)
	data, _ := os.ReadFile(filepath.Join(dir, FileName))
	if strings.Contains(string(data), "last_ts") {
		t.Fatalf("a device with no counter lists one:\n%s", data)
	}
}
