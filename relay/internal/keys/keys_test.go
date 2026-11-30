package keys

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCreateThenLoadSameKey(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "cfg")
	a, err := LoadOrCreate(dir)
	if err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(filepath.Join(dir, FileName))
	if (runtime.GOOS != "windows" && st.Mode().Perm() != 0o600) || st.Size() != 32 {
		t.Fatalf("mode %v size %d", st.Mode(), st.Size())
	}
	b, err := LoadOrCreate(dir)
	if err != nil || !bytes.Equal(a.Public, b.Public) || !bytes.Equal(a.Private, b.Private) {
		t.Fatal("second load differs")
	}
	if Insecure(dir) {
		t.Fatal("0600 reported insecure")
	}
	expose(t, filepath.Join(dir, FileName))
	if !Insecure(dir) {
		t.Fatal("a key readable by others is not reported")
	}
	if err := MakePrivate(dir); err != nil || Insecure(dir) {
		t.Fatalf("MakePrivate: %v, still insecure %v", err, Insecure(dir))
	}
}

func TestWrongSizeIsNeverReplaced(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	os.WriteFile(path, []byte("short"), 0o600)
	if _, err := LoadOrCreate(dir); err == nil {
		t.Fatal("accepted a 5-byte key")
	}
	if got, _ := os.ReadFile(path); string(got) != "short" {
		t.Fatal("key file overwritten")
	}
}

func TestLoadMissing(t *testing.T) {
	if _, err := Load(t.TempDir()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}
