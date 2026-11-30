package devices

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"testing"

	"github.com/nytafar/obsidian-herdr/relay/internal/perm"
)

func key(b byte) []byte {
	k := make([]byte, 32)
	for i := range k {
		k[i] = b
	}
	return k
}

func TestNewIDShape(t *testing.T) {
	if id := NewID(); !regexp.MustCompile(`^d_[0-9a-f]{12}$`).MatchString(id) {
		t.Fatal(id)
	}
}

func TestEmptyStoreKnowsNobody(t *testing.T) {
	s := Open(t.TempDir())
	if _, err := s.Authorize(key(1)); !errors.Is(err, ErrUnknown) {
		t.Fatal(err)
	}
}

func TestPairAuthorizeRevoke(t *testing.T) {
	dir := t.TempDir()
	s := Open(dir)
	id, err := s.ProposeID(key(1))
	if err != nil {
		t.Fatal(err)
	}
	d, err := s.Pair(key(1), "Pixel", id)
	if err != nil || d.ID != id {
		t.Fatal(d, err)
	}
	if got, err := s.Authorize(key(1)); err != nil || got.ID != id {
		t.Fatal(got, err)
	}
	st, _ := os.Stat(filepath.Join(dir, FileName))
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode())
	}
	if perm.Exposed(filepath.Join(dir, FileName)) {
		t.Fatal("devices.json is readable by others")
	}
	r, err := s.Revoke(id)
	if err != nil || r.RevokedAt == nil {
		t.Fatal(r, err)
	}
	if _, err := s.Authorize(key(1)); !errors.Is(err, ErrRevoked) {
		t.Fatal(err)
	}
	if _, err := s.ProposeID(key(1)); !errors.Is(err, ErrRevoked) {
		t.Fatal(err)
	}
	if _, err := s.Pair(key(1), "again", NewID()); !errors.Is(err, ErrRevoked) {
		t.Fatal(err)
	}
	// Revoked devices stay listed.
	if list, _ := s.List(); len(list) != 1 || !list[0].Revoked() {
		t.Fatal(list)
	}
	// Another process sees the revoke at once: nothing is cached.
	if _, err := Open(dir).Authorize(key(1)); !errors.Is(err, ErrRevoked) {
		t.Fatal(err)
	}
}

func TestRevokeUnknown(t *testing.T) {
	if _, err := Open(t.TempDir()).Revoke("d_000000000000"); !errors.Is(err, ErrUnknown) {
		t.Fatal(err)
	}
}

func TestPairAgainKeepsIDTakesName(t *testing.T) {
	s := Open(t.TempDir())
	a, _ := s.Pair(key(1), "one", NewID())
	b, err := s.Pair(key(1), "two", NewID())
	if err != nil || b.ID != a.ID || b.Name != "two" {
		t.Fatal(b, err)
	}
	if id, _ := s.ProposeID(key(1)); id != a.ID {
		t.Fatal(id)
	}
}

func TestPairWithTakenOrBadIDGetsAFreshOne(t *testing.T) {
	s := Open(t.TempDir())
	a, _ := s.Pair(key(1), "one", NewID())
	b, _ := s.Pair(key(2), "two", a.ID)
	c, _ := s.Pair(key(3), "three", "bogus")
	if b.ID == a.ID || c.ID == "bogus" || c.ID == a.ID || c.ID == b.ID {
		t.Fatal(a.ID, b.ID, c.ID)
	}
}

func TestTouch(t *testing.T) {
	s := Open(t.TempDir())
	a, _ := s.Pair(key(1), "one", NewID())
	if a.LastSeen != nil {
		t.Fatal("last seen set at pairing")
	}
	if err := s.Touch(a.ID); err != nil {
		t.Fatal(err)
	}
	if g, _ := s.Get(a.ID); g.LastSeen == nil {
		t.Fatal("not touched")
	}
}

// A file that cannot be trusted refuses everyone.
func TestUnreadableStoreFailsClosed(t *testing.T) {
	cases := map[string]string{
		"not json":      `{`,
		"bad key":       `{"devices":[{"id":"d_000000000001","public_key":"short"}]}`,
		"bad id":        `{"devices":[{"id":"x","public_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"}]}`,
		"duplicate key": `{"devices":[{"id":"d_000000000001","public_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"},{"id":"d_000000000002","public_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"}]}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			os.WriteFile(filepath.Join(dir, FileName), []byte(body), 0o600)
			s := Open(dir)
			if _, err := s.Authorize(key(1)); err == nil || errors.Is(err, ErrUnknown) {
				t.Fatalf("authorize: %v", err)
			}
			if _, err := s.Pair(key(2), "x", NewID()); err == nil {
				t.Fatal("paired into a broken store")
			}
		})
	}
}

func TestValidFileAuthorizes(t *testing.T) {
	dir := t.TempDir()
	body := `{"devices":[{"id":"d_000000000001","name":"p","public_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE","paired_at":"2026-11-29T00:00:00Z","last_seen":null,"revoked_at":null,"future":1}]}`
	os.WriteFile(filepath.Join(dir, FileName), []byte(body), 0o600)
	if d, err := Open(dir).Authorize(key(1)); err != nil || d.ID != "d_000000000001" {
		t.Fatal(d, err)
	}
}
