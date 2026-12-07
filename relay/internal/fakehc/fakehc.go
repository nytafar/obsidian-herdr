// Package fakehc is a stand-in `hc connect` for tests, on every OS the
// relay runs on, where the tests used to write sh scripts (Windows has no
// sh). A test package's TestMain calls Main first; Install links the test
// binary into a directory as fakehc(.exe) with fakehc.json beside it, and
// that copy, run by the relay, behaves as the json says instead of running
// tests. Only tests import it.
package fakehc

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Modes, each after appending the process's pid to PIDs:
const (
	Echo = "echo" // copy stdin to stdout (sh: exec cat)
	// Big answers its first line with the file Big, then echoes.
	Big = "big"
	// Exit3 exits 3 after its first line.
	Exit3 = "exit3"
	// Bye prints "bye" after its first line and exits 0.
	Bye = "bye"
	// Stubborn ignores stdin's end and SIGTERM for a minute; only a kill ends it.
	Stubborn = "stubborn"
	// Sleep sleeps a minute without reading stdin; SIGTERM ends it.
	Sleep = "sleep"
	// Grandchild starts a child that writes 200 MB to the stdout it
	// inherits, sleeps a second and exits 0 after its first line: the
	// child outlives it holding its stdout.
	Grandchild = "grandchild"
	// Breakaway starts a child that sleeps a minute, as hc starts its core:
	// on Windows with CREATE_BREAKAWAY_FROM_JOB, so it leaves the session's
	// job; then echoes. The child appends its pid too; when Windows refuses
	// the breakaway, the fake appends -1 instead and starts nothing.
	Breakaway = "breakaway"
	// Plain answers each JSON-RPC line the way hc's plain mode does, with
	// the result {"method": <the request's method>}.
	Plain = "plain"
	// zeros is the grandchild: 200 MB of zeros to stdout, until a write fails.
	zeros = "zeros"
)

// Conf is fakehc.json.
type Conf struct {
	Mode string `json:"mode"`
	PIDs string `json:"pids,omitempty"`
	Big  string `json:"big,omitempty"`
	// Terminals, with Echo: a connection whose first byte opens a JSON
	// object is the relay's own plain-mode core connection, and its
	// terminal.list is answered with {"terminals": <this file>}, read on
	// every call; every other connection echoes.
	Terminals string `json:"terminals,omitempty"`
}

const baseName = "fakehc"

const envMode = "GJETR_FAKEHC_MODE"

func exeName() string {
	if runtime.GOOS == "windows" {
		return baseName + ".exe"
	}
	return baseName
}

// Main runs the fake and exits when this binary is an installed fake; it
// returns at once otherwise.
func Main() {
	exe, err := os.Executable()
	if err != nil || !strings.EqualFold(filepath.Base(exe), exeName()) {
		return
	}
	data, err := os.ReadFile(filepath.Join(filepath.Dir(exe), baseName+".json"))
	if err != nil {
		syscall.Exit(90)
	}
	var c Conf
	if err := json.Unmarshal(data, &c); err != nil {
		syscall.Exit(91)
	}
	if m := os.Getenv(envMode); m != "" {
		c.Mode = m
	}
	// syscall.Exit, not os.Exit: a test binary built with -race sleeps a
	// second in os.Exit (GORACE atexit_sleep_ms), which a fake hc must not.
	syscall.Exit(Run(c))
}

// Install links (or copies) the running test binary into dir as the fake
// and writes c beside it. It returns the fake's path.
func Install(t testing.TB, dir string, c Conf) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, exeName())
	if err := os.Link(self, path); err != nil {
		if err := copyFile(self, path); err != nil {
			t.Fatal(err)
		}
	}
	data, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(dir, baseName+".json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o700)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// Run behaves as c says and returns the exit code.
func Run(c Conf) int {
	note := func(pid int) {
		if c.PIDs == "" {
			return
		}
		if f, err := os.OpenFile(c.PIDs, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600); err == nil {
			f.WriteString(strconv.Itoa(pid) + "\n") //nolint:errcheck
			f.Close()
		}
	}
	note(os.Getpid())
	in := bufio.NewReader(os.Stdin)
	line := func() bool { _, err := in.ReadString('\n'); return err == nil }
	switch c.Mode {
	case Echo:
		if c.Terminals != "" {
			if b, err := in.Peek(1); err == nil && b[0] == '{' {
				return core(in, c.Terminals)
			}
		}
		io.Copy(os.Stdout, in) //nolint:errcheck
	case Big:
		if !line() {
			return 1
		}
		data, err := os.ReadFile(c.Big)
		if err != nil {
			return 1
		}
		os.Stdout.Write(data)  //nolint:errcheck
		io.Copy(os.Stdout, in) //nolint:errcheck
	case Plain:
		for {
			text, err := in.ReadString('\n')
			if err != nil {
				return 0
			}
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			if json.Unmarshal([]byte(text), &req) != nil || len(req.ID) == 0 {
				continue
			}
			method, _ := json.Marshal(req.Method)
			os.Stdout.WriteString(`{"id":` + string(req.ID) + `,"jsonrpc":"2.0","result":{"method":` + string(method) + "}}\n") //nolint:errcheck
		}
	case Exit3:
		line()
		return 3
	case Bye:
		line()
		os.Stdout.WriteString("bye") //nolint:errcheck
	case Stubborn:
		signal.Ignore(syscall.SIGTERM)
		time.Sleep(time.Minute)
	case Sleep:
		time.Sleep(time.Minute)
	case Breakaway:
		exe, err := os.Executable()
		if err != nil {
			return 1
		}
		cmd := exec.Command(exe, "connect")
		cmd.Env = append(os.Environ(), envMode+"="+Sleep)
		cmd.SysProcAttr = breakawayAttr()
		if err := cmd.Start(); err != nil {
			note(-1)
		}
		io.Copy(os.Stdout, in) //nolint:errcheck
	case Grandchild:
		line()
		exe, err := os.Executable()
		if err != nil {
			return 1
		}
		cmd := exec.Command(exe, "connect")
		cmd.Env = append(os.Environ(), envMode+"="+zeros)
		cmd.Stdout = os.Stdout
		if err := cmd.Start(); err != nil {
			return 1
		}
		time.Sleep(time.Second)
	case zeros:
		buf := make([]byte, 64*1024)
		for n := 0; n < 200_000_000; n += len(buf) {
			if _, err := os.Stdout.Write(buf); err != nil {
				return 0
			}
		}
	default:
		os.Stderr.WriteString("fakehc: unknown mode " + c.Mode + "\n") //nolint:errcheck
		return 92
	}
	return 0
}

// core answers plain-mode JSON-RPC lines as a core would the relay's own
// calls: terminal.list from the file terminals, anything else with {}.
func core(in *bufio.Reader, terminals string) int {
	for {
		text, err := in.ReadString('\n')
		if err != nil {
			return 0
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal([]byte(text), &req) != nil || len(req.ID) == 0 {
			continue
		}
		result := "{}"
		if req.Method == "terminal.list" {
			list := "[]"
			if data, err := os.ReadFile(terminals); err == nil && strings.TrimSpace(string(data)) != "" {
				list = strings.TrimSpace(string(data))
			}
			result = `{"terminals":` + list + `}`
		}
		os.Stdout.WriteString(`{"id":` + string(req.ID) + `,"jsonrpc":"2.0","result":` + result + "}\n") //nolint:errcheck
	}
}
