package cli

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOpenLogAppendsAndMovesABigOneAside(t *testing.T) {
	path := filepath.Join(t.TempDir(), "logs", "gjetr-relay.log")
	f, err := openLog(path)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString("one\n")
	f.Close()
	f, _ = openLog(path)
	f.WriteString("two\n")
	f.Close()
	if b, _ := os.ReadFile(path); string(b) != "one\ntwo\n" {
		t.Fatalf("%q", b)
	}
	os.WriteFile(path, make([]byte, logKeep+1), 0o600)
	f, _ = openLog(path)
	f.WriteString("fresh\n")
	f.Close()
	if b, _ := os.ReadFile(path); string(b) != "fresh\n" {
		t.Fatalf("%q", b)
	}
	if st, err := os.Stat(path + ".1"); err != nil || st.Size() != logKeep+1 {
		t.Fatal("the big log was not kept as .1", err)
	}
}
