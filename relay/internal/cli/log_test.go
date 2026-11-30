package cli

import (
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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

// serve --log sends a failure to start to the log file, not to stderr.
func TestServeLogsAFailureToStart(t *testing.T) {
	env, _, errb, _ := testEnv(t, nil)
	logFile := filepath.Join(t.TempDir(), "relay.log")
	// A port this test holds: serve fails to listen after opening the log.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	if rc := run(env, "serve", "--port", port, "--log", logFile); rc == 0 {
		t.Fatal("serve started on a port in use")
	}
	b, _ := os.ReadFile(logFile)
	if !strings.Contains(string(b), "listen") || errb.Len() != 0 {
		t.Fatalf("log %q, stderr %q", b, errb.String())
	}
}
