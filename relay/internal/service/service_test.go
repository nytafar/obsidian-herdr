package service

import (
	"context"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

func svc(t *testing.T, goos string, f *runner.Fake) *Service {
	return &Service{R: f, GOOS: goos, Home: t.TempDir(), Exe: "/home/lasse/.local/bin/gjetr-relay", UID: 1000, User: "lasse"}
}

func TestUnitText(t *testing.T) {
	s := svc(t, "linux", &runner.Fake{})
	want := `# Written by gjetr-relay service install. Run it again rather than editing.
[Unit]
Description=Gjetr relay (herdr-core for Gjetr on a phone)
After=network-online.target

[Service]
ExecStart="/home/lasse/.local/bin/gjetr-relay" serve
Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=10

[Install]
WantedBy=default.target
`
	if got := s.UnitText(); got != want {
		t.Fatalf("got\n%s", got)
	}
}

func TestUnitQuotesOddPathsAndCarriesEnv(t *testing.T) {
	s := svc(t, "linux", &runner.Fake{})
	s.Exe = `/opt/my dir/50%$x"y`
	s.Env = map[string]string{"GJETR_RELAY_HOME": "/tmp/relay home"}
	got := s.UnitText()
	if !strings.Contains(got, `ExecStart="/opt/my dir/50%%$$x\"y" serve`) {
		t.Fatal(got)
	}
	if !strings.Contains(got, `Environment="GJETR_RELAY_HOME=/tmp/relay home"`) {
		t.Fatal(got)
	}
}

func TestPlistIsWellFormedAndEscaped(t *testing.T) {
	s := svc(t, "darwin", &runner.Fake{})
	s.Exe = "/Users/l/bin/a&b<c>/gjetr-relay"
	s.Env = map[string]string{"GJETR_RELAY_HOME": "/x"}
	text := s.PlistText()
	d := xml.NewDecoder(strings.NewReader(text))
	d.Strict = true
	var strs []string
	inString := false
	for {
		tok, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("not well-formed: %v\n%s", err, text)
		}
		switch v := tok.(type) {
		case xml.StartElement:
			inString = v.Name.Local == "string"
		case xml.CharData:
			if inString {
				strs = append(strs, string(v))
			}
		case xml.EndElement:
			inString = false
		}
	}
	want := []string{Label, "/Users/l/bin/a&b<c>/gjetr-relay", "serve", "/x", filepath.Join(s.Home, "Library/Logs/gjetr-relay.log")}
	if !reflect.DeepEqual(strs, want) {
		t.Fatalf("strings %q", strs)
	}
	for _, k := range []string{"<key>RunAtLoad</key>\n\t<true/>", "<key>SuccessfulExit</key>\n\t\t<false/>"} {
		if !strings.Contains(text, k) {
			t.Fatalf("missing %q", k)
		}
	}
}

func TestSystemdInstallStatusUninstall(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"systemctl --user daemon-reload":                     runner.OK(""),
		"systemctl --user enable gjetr-relay.service":        runner.OK(""),
		"systemctl --user restart gjetr-relay.service":       runner.OK(""),
		"systemctl --user is-enabled gjetr-relay.service":    runner.OK("enabled\n"),
		"systemctl --user is-active gjetr-relay.service":     runner.OK("active\n"),
		"loginctl show-user lasse -p Linger":                 runner.OK("Linger=no\n"),
		"systemctl --user disable --now gjetr-relay.service": runner.OK(""),
	}}
	s := svc(t, "linux", f)
	st, err := s.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := Status{Manager: "systemd", Installed: true, Enabled: true, Running: true, UnitPath: filepath.Join(s.Home, ".config/systemd/user/gjetr-relay.service")}
	if st.Linger == nil || *st.Linger {
		t.Fatalf("linger %v", st.Linger)
	}
	st.Linger = nil
	if st != want {
		t.Fatalf("%+v", st)
	}
	got, _ := os.ReadFile(want.UnitPath)
	if string(got) != s.UnitText() {
		t.Fatal("unit file differs")
	}
	calls := f.Joined()[:3]
	if !reflect.DeepEqual(calls, []string{"systemctl --user daemon-reload", "systemctl --user enable gjetr-relay.service", "systemctl --user restart gjetr-relay.service"}) {
		t.Fatal(calls)
	}
	f.Calls = nil
	if _, err := s.Uninstall(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(want.UnitPath); !os.IsNotExist(err) {
		t.Fatal("unit left")
	}
	if c := f.Joined(); c[0] != "systemctl --user disable --now gjetr-relay.service" || c[1] != "systemctl --user daemon-reload" {
		t.Fatal(c)
	}
}

func TestSystemdInstallReportsAFailedStep(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"systemctl --user daemon-reload": runner.Fail("Failed to connect to bus: No medium found"),
	}}
	_, err := svc(t, "linux", f).Install(context.Background())
	if err == nil || !strings.Contains(err.Error(), "Failed to connect to bus") {
		t.Fatal(err)
	}
}

func TestLaunchdInstallAndStatus(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"launchctl enable gui/501/" + Label: runner.OK(""),
		"launchctl print gui/501/" + Label:  runner.OK("gui/501/x = {\n\tstate = running\n}"),
	}}
	s := svc(t, "darwin", f)
	s.UID = 501
	path := filepath.Join(s.Home, "Library/LaunchAgents", Label+".plist")
	f.Answers["launchctl bootstrap gui/501 "+path] = runner.OK("")
	st, err := s.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.Manager != "launchd" || !st.Installed || !st.Enabled || !st.Running || st.Linger != nil || st.UnitPath != path {
		t.Fatalf("%+v", st)
	}
	want := []string{"launchctl bootout gui/501/" + Label, "launchctl enable gui/501/" + Label, "launchctl bootstrap gui/501 " + path}
	var got []string
	for _, c := range f.Joined() {
		if !strings.HasPrefix(c, "launchctl print") {
			got = append(got, c)
		}
	}
	if !reflect.DeepEqual(got[:3], want) {
		t.Fatal(got)
	}
}

func init() {
	// Fakes never let a job go; keep the waits short.
	launchdStopWait = 50 * time.Millisecond
	bootstrapRetry = 10 * time.Millisecond
}

// slowStart is launchd as measured on macOS 26: the job is not running yet
// for the first status reads after bootstrap.
type slowStart struct {
	*runner.Fake
	notYet int
}

func (r *slowStart) Run(ctx context.Context, name string, args ...string) runner.Result {
	if name == "launchctl" && len(args) > 0 && args[0] == "print" && r.notYet > 0 {
		r.notYet--
		r.Fake.Run(ctx, name, args...)
		return runner.OK("gui/501/x = {\n\tstate = not running\n}")
	}
	return r.Fake.Run(ctx, name, args...)
}

func TestLaunchdInstallWaitsForTheJob(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"launchctl enable gui/501/" + Label: runner.OK(""),
		"launchctl print gui/501/" + Label:  runner.OK("gui/501/x = {\n\tstate = running\n}"),
	}}
	r := &slowStart{Fake: f, notYet: 2}
	s := svc(t, "darwin", f)
	s.R = r
	s.UID = 501
	path := filepath.Join(s.Home, "Library/LaunchAgents", Label+".plist")
	f.Answers["launchctl bootstrap gui/501 "+path] = runner.OK("")
	st, err := s.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !st.Running || r.notYet != 0 {
		t.Fatalf("%+v, %d reads left", st, r.notYet)
	}
}

// gone answers "launchctl print" as not loaded once bootout ran, and fails
// the first `failBoots` bootstraps, as launchd does while the old job is
// still on its way out.
type replacing struct {
	*runner.Fake
	bootedOut bool
	failBoots int
}

func (r *replacing) Run(ctx context.Context, name string, args ...string) runner.Result {
	if name == "launchctl" && len(args) > 0 {
		switch args[0] {
		case "bootout":
			r.bootedOut = true
		case "print":
			if r.bootedOut {
				r.Fake.Run(ctx, name, args...)
				return runner.Result{Err: runner.ExitErr}
			}
		case "bootstrap":
			r.bootedOut = false
			if r.failBoots > 0 {
				r.failBoots--
				r.Fake.Run(ctx, name, args...)
				return runner.Result{Err: runner.ExitErr, Stderr: []byte("Bootstrap failed: 5: Input/output error")}
			}
		}
	}
	return r.Fake.Run(ctx, name, args...)
}

func TestLaunchdInstallReplacesARunningJob(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{
		"launchctl enable gui/501/" + Label: runner.OK(""),
		"launchctl print gui/501/" + Label:  runner.OK("gui/501/x = {\n\tstate = running\n}"),
	}}
	r := &replacing{Fake: f, failBoots: 1}
	s := svc(t, "darwin", f)
	s.R = r
	s.UID = 501
	path := filepath.Join(s.Home, "Library/LaunchAgents", Label+".plist")
	f.Answers["launchctl bootstrap gui/501 "+path] = runner.OK("")
	st, err := s.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !st.Running {
		t.Fatalf("%+v", st)
	}
	boots := 0
	for _, c := range f.Joined() {
		if strings.HasPrefix(c, "launchctl bootstrap") {
			boots++
		}
	}
	if boots != 2 {
		t.Fatalf("bootstraps %d: %v", boots, f.Joined())
	}
}

func TestUnsupported(t *testing.T) {
	if _, err := svc(t, "freebsd", &runner.Fake{}).Install(context.Background()); err != ErrUnsupported {
		t.Fatal(err)
	}
}
