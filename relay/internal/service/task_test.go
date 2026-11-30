package service

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

func winSvc(t *testing.T, f *runner.Fake) *Service {
	s := svc(t, "windows", f)
	s.Exe = `C:\Users\A B\.local\bin\gjetr-relay.exe`
	s.User = `PAKKE\marti`
	s.SID = "S-1-5-21-1-2-3-1001"
	return s
}

type taskDef struct {
	Triggers struct {
		Logon struct {
			Enabled bool   `xml:"Enabled"`
			UserID  string `xml:"UserId"`
		} `xml:"LogonTrigger"`
	} `xml:"Triggers"`
	Principal struct {
		UserID    string `xml:"UserId"`
		LogonType string `xml:"LogonType"`
		RunLevel  string `xml:"RunLevel"`
	} `xml:"Principals>Principal"`
	Settings struct {
		Multiple string `xml:"MultipleInstancesPolicy"`
		Limit    string `xml:"ExecutionTimeLimit"`
		Enabled  bool   `xml:"Enabled"`
		Batt     bool   `xml:"DisallowStartIfOnBatteries"`
	} `xml:"Settings"`
	Exec struct {
		Command   string `xml:"Command"`
		Arguments string `xml:"Arguments"`
	} `xml:"Actions>Exec"`
}

func parseTask(t *testing.T, text string) taskDef {
	t.Helper()
	d := xml.NewDecoder(strings.NewReader(text))
	d.CharsetReader = func(_ string, r io.Reader) (io.Reader, error) { return r, nil }
	var def taskDef
	if err := d.Decode(&def); err != nil {
		t.Fatalf("%v\n%s", err, text)
	}
	return def
}

func TestTaskXML(t *testing.T) {
	s := winSvc(t, &runner.Fake{})
	s.Env = map[string]string{"GJETR_RELAY_HOME": `C:\relay home`}
	s.LogPath = `C:\Users\A B\AppData\Local\gjetr-relay\gjetr-relay.log`
	def := parseTask(t, s.TaskXML())
	if def.Exec.Command != `%SystemRoot%\System32\conhost.exe` {
		t.Fatal(def.Exec.Command)
	}
	if want := `--headless "C:\Users\A B\.local\bin\gjetr-relay.exe" serve --home "C:\relay home" --log "C:\Users\A B\AppData\Local\gjetr-relay\gjetr-relay.log"`; def.Exec.Arguments != want {
		t.Fatalf("args %q", def.Exec.Arguments)
	}
	if !def.Triggers.Logon.Enabled || def.Triggers.Logon.UserID != s.SID || def.Principal.UserID != s.SID {
		t.Fatalf("%+v", def)
	}
	if def.Principal.LogonType != "InteractiveToken" || def.Principal.RunLevel != "LeastPrivilege" {
		t.Fatalf("principal %+v", def.Principal)
	}
	if def.Settings.Multiple != "IgnoreNew" || def.Settings.Limit != "PT0S" || !def.Settings.Enabled || def.Settings.Batt {
		t.Fatalf("settings %+v", def.Settings)
	}
	if s.UnitPath() != `\gjetr-relay` {
		t.Fatal(s.UnitPath())
	}
	if want := "<SecurityDescriptor>D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;" + s.SID + ")</SecurityDescriptor>"; !strings.Contains(s.TaskXML(), want) {
		t.Fatal("the user lacks full control of the task")
	}
}

func TestTaskXMLEscapes(t *testing.T) {
	s := winSvc(t, &runner.Fake{})
	s.Exe = `C:\a&b<c>\gjetr-relay.exe`
	def := parseTask(t, s.TaskXML())
	if def.Exec.Arguments != `--headless C:\a&b<c>\gjetr-relay.exe serve` {
		t.Fatalf("%q", def.Exec.Arguments)
	}
}

func TestWindowsArg(t *testing.T) {
	for in, want := range map[string]string{
		`C:\x\y.exe`:         `C:\x\y.exe`,
		`C:\a b\`:            `"C:\a b\\"`,
		`say "hi"`:           `"say \"hi\""`,
		``:                   `""`,
		`a\\"b c`:            `"a\\\\\"b c"`,
		`C:\Program Files\x`: `"C:\Program Files\x"`,
	} {
		if got := windowsArg(in); got != want {
			t.Errorf("windowsArg(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestUTF16File(t *testing.T) {
	b := utf16File("<a>\nø</a>")
	if !bytes.HasPrefix(b, []byte{0xFF, 0xFE}) {
		t.Fatal("no BOM")
	}
	u := make([]uint16, (len(b)-2)/2)
	for i := range u {
		u[i] = uint16(b[2+2*i]) | uint16(b[3+2*i])<<8
	}
	if got := string(utf16.Decode(u)); got != "<a>\r\nø</a>" {
		t.Fatalf("%q", got)
	}
}

func TestWindowsInstallStopsCreatesRuns(t *testing.T) {
	var created []byte
	var ran atomic.Bool
	f := &runner.Fake{Func: func(argv []string) (runner.Result, bool) {
		if argv[0] != "schtasks" {
			return runner.Result{}, false
		}
		switch argv[1] {
		case "/Create":
			created, _ = os.ReadFile(argv[5])
		case "/Run":
			ran.Store(true)
		case "/Query":
			return runner.OK("<?xml version=\"1.0\"?><Task><Settings><Enabled>true</Enabled></Settings></Task>"), true
		}
		return runner.OK(""), true
	}}
	s := winSvc(t, f)
	var stops int
	s.StopDaemon = func(context.Context, time.Duration) error { stops++; return nil }
	s.DaemonRunning = ran.Load
	s.Exe = filepath.Join(t.TempDir(), "gjetr-relay.exe")
	old := s.Exe + ".old"
	os.WriteFile(old, []byte("x"), 0o600)
	st, err := s.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if stops != 1 {
		t.Fatalf("stops %d", stops)
	}
	calls := f.Joined()
	// Registered first, then the running relay stopped, then started.
	if len(calls) < 3 || !strings.HasPrefix(calls[0], "schtasks /Create /TN gjetr-relay /XML ") || !strings.HasSuffix(calls[0], " /F") || calls[1] != "schtasks /End /TN gjetr-relay" || calls[2] != "schtasks /Run /TN gjetr-relay" {
		t.Fatalf("calls %v", calls)
	}
	if !bytes.HasPrefix(created, []byte{0xFF, 0xFE}) || len(created) < 100 {
		t.Fatalf("task file %q", created)
	}
	if st.Manager != "taskscheduler" || !st.Installed || !st.Enabled || !st.Running || st.Linger != nil || st.UnitPath != `\gjetr-relay` {
		t.Fatalf("%+v", st)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("the moved-aside binary is left")
	}
}

// A refused registration (measured: an unelevated user replacing a task an
// elevated session made without the user's full control) stops nothing.
func TestWindowsInstallFailsWithSchtasks(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{"schtasks /End /TN gjetr-relay": runner.OK("")}}
	s := winSvc(t, f)
	stopped := false
	s.StopDaemon = func(context.Context, time.Duration) error { stopped = true; return nil }
	if _, err := s.Install(context.Background()); err == nil || !strings.Contains(err.Error(), "schtasks /Create") {
		t.Fatal(err)
	}
	if stopped {
		t.Fatal("stopped the running relay before the task was registered")
	}
}

func TestWindowsStatus(t *testing.T) {
	// schtasks may print the definition as UTF-16: NULs between characters.
	nul := strings.Join(strings.Split("<Task><Settings><Enabled>false</Enabled></Settings></Task>", ""), "\x00")
	f := &runner.Fake{Answers: map[string]runner.Result{"schtasks /Query /TN gjetr-relay /XML": runner.OK(nul)}}
	s := winSvc(t, f)
	st := s.Status(context.Background())
	if !st.Installed || st.Enabled || st.Running {
		t.Fatalf("%+v", st)
	}
	st = winSvc(t, &runner.Fake{}).Status(context.Background())
	if st.Installed || st.Enabled || st.Running || st.Manager != "taskscheduler" {
		t.Fatalf("%+v", st)
	}
}

func TestWindowsUninstall(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"schtasks /End /TN gjetr-relay":       runner.OK(""),
		"schtasks /Query /TN gjetr-relay":     runner.OK("gjetr-relay"),
		"schtasks /Delete /TN gjetr-relay /F": runner.OK(""),
	}}
	s := winSvc(t, f)
	stopped := false
	s.StopDaemon = func(context.Context, time.Duration) error { stopped = true; return nil }
	if _, err := s.Uninstall(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !stopped || !strings.Contains(strings.Join(f.Joined(), "\n"), "schtasks /Delete /TN gjetr-relay /F") {
		t.Fatalf("%v", f.Joined())
	}
	// Not installed: nothing to delete, and no error.
	f = &runner.Fake{}
	if _, err := winSvc(t, f).Uninstall(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, c := range f.Joined() {
		if strings.Contains(c, "/Delete") {
			t.Fatal(c)
		}
	}
}

// schtasks /End leaves the relay running, so a daemon that will not stop
// stops the install instead of a second relay being started beside it.
func TestWindowsInstallStopsWhenTheDaemonWillNot(t *testing.T) {
	f := &runner.Fake{Func: func(argv []string) (runner.Result, bool) { return runner.OK(""), true }}
	s := winSvc(t, f)
	s.StopDaemon = func(context.Context, time.Duration) error { return errors.New("the daemon did not stop within 10s") }
	_, err := s.Install(context.Background())
	if err == nil || !strings.Contains(err.Error(), "did not stop") {
		t.Fatal(err)
	}
	for _, c := range f.Joined() {
		if strings.Contains(c, "/Run") {
			t.Fatalf("went on to %s", c)
		}
	}
	if _, err := s.Uninstall(context.Background()); err == nil {
		t.Fatal("uninstall went on")
	}
}
