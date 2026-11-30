// Package service installs the daemon as a per-user service: a systemd user
// unit on Linux, a LaunchAgent on macOS, a Task Scheduler logon task on
// Windows (task.go). Install writes the definition, enables and (re)starts
// it, and is idempotent, so running it again after an upgrade restarts the
// new binary. Nothing here needs root or administrator rights.
package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

// Unit is the systemd unit name.
const Unit = "gjetr-relay.service"

// Label is the launchd label.
const Label = "com.github.nytafar.gjetr-relay"

// Status is `service status|install|uninstall --json`.
type Status struct {
	Manager   string `json:"manager"`
	Installed bool   `json:"installed"`
	Enabled   bool   `json:"enabled"`
	Running   bool   `json:"running"`
	UnitPath  string `json:"unit_path"`
	Linger    *bool  `json:"linger"`
}

// Service holds what install needs. R is replaced in tests.
type Service struct {
	R    runner.Runner
	GOOS string
	Home string
	Exe  string // absolute path of gjetr-relay
	UID  int
	User string
	Env  map[string]string // passed to the daemon (GJETR_RELAY_HOME when set)

	// Windows only. SID is the user the task runs as. DaemonRunning says
	// whether the daemon answers on its control socket; StopDaemon asks it
	// to stop there and waits up to wait for it to go.
	SID           string
	LogPath       string // where the task's daemon logs (serve --log)
	DaemonRunning func() bool
	StopDaemon    func(ctx context.Context, wait time.Duration) error
}

// ErrUnsupported: no service manager for this OS.
var ErrUnsupported = errors.New("services are supported on Linux (systemd), macOS (launchd) and Windows (Task Scheduler) only")

func (s *Service) manager() (string, error) {
	switch s.GOOS {
	case "linux":
		return "systemd", nil
	case "darwin":
		return "launchd", nil
	case "windows":
		return "taskscheduler", nil
	}
	return "", ErrUnsupported
}

// UnitPath is where the unit or plist goes; on Windows the task's path in
// the Task Scheduler library.
func (s *Service) UnitPath() string {
	if s.GOOS == "windows" {
		return taskPath
	}
	if s.GOOS == "darwin" {
		return filepath.Join(s.Home, "Library", "LaunchAgents", Label+".plist")
	}
	return filepath.Join(s.Home, ".config", "systemd", "user", Unit)
}

// systemdQuote quotes one word for ExecStart= and Environment=.
func systemdQuote(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`, `$`, `$$`)
	return `"` + r.Replace(s) + `"`
}

func (s *Service) envKeys() []string {
	keys := make([]string, 0, len(s.Env))
	for k := range s.Env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// UnitText is the systemd user unit.
func (s *Service) UnitText() string {
	var b strings.Builder
	b.WriteString("# Written by gjetr-relay service install. Run it again rather than editing.\n")
	b.WriteString("[Unit]\nDescription=Gjetr relay (herdr-core for Gjetr on a phone)\n")
	b.WriteString("After=network-online.target\n\n[Service]\n")
	b.WriteString("ExecStart=" + systemdQuote(s.Exe) + " serve\n")
	for _, k := range s.envKeys() {
		b.WriteString("Environment=" + systemdQuote(k+"="+s.Env[k]) + "\n")
	}
	b.WriteString("Restart=on-failure\nRestartSec=2\n")
	// SIGTERM to the daemon only, so it closes sessions with 4020 and ends
	// its hc children itself; anything left is killed after the timeout.
	b.WriteString("KillMode=mixed\nTimeoutStopSec=10\n\n")
	b.WriteString("[Install]\nWantedBy=default.target\n")
	return b.String()
}

func xmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;").Replace(s)
}

// PlistText is the LaunchAgent.
func (s *Service) PlistText() string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by gjetr-relay service install. Run it again rather than editing. -->
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>` + Label + `</string>
	<key>ProgramArguments</key>
	<array>
		<string>` + xmlEscape(s.Exe) + `</string>
		<string>serve</string>
	</array>
`)
	if len(s.Env) > 0 {
		b.WriteString("\t<key>EnvironmentVariables</key>\n\t<dict>\n")
		for _, k := range s.envKeys() {
			b.WriteString("\t\t<key>" + xmlEscape(k) + "</key>\n\t\t<string>" + xmlEscape(s.Env[k]) + "</string>\n")
		}
		b.WriteString("\t</dict>\n")
	}
	b.WriteString(`	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ExitTimeOut</key>
	<integer>10</integer>
	<key>StandardErrorPath</key>
	<string>` + xmlEscape(filepath.Join(s.Home, "Library", "Logs", "gjetr-relay.log")) + `</string>
</dict>
</plist>
`)
	return b.String()
}

func (s *Service) domain() string { return "gui/" + strconv.Itoa(s.UID) }
func (s *Service) target() string { return s.domain() + "/" + Label }

func (s *Service) run(ctx context.Context, name string, args ...string) error {
	res := s.R.Run(ctx, name, args...)
	if res.Err != nil {
		return fmt.Errorf("%s %s: %s", name, strings.Join(args, " "), firstLine(res.Output()))
	}
	return nil
}

// Install writes the unit, enables it and (re)starts it.
func (s *Service) Install(ctx context.Context) (Status, error) {
	if _, err := s.manager(); err != nil {
		return Status{}, err
	}
	if s.GOOS == "windows" {
		return s.installTask(ctx)
	}
	path := s.UnitPath()
	text := s.UnitText()
	if s.GOOS == "darwin" {
		text = s.PlistText()
		os.MkdirAll(filepath.Join(s.Home, "Library", "Logs"), 0o755) //nolint:errcheck
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return Status{}, err
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		return Status{}, err
	}
	if s.GOOS == "darwin" {
		// bootout fails when it is not loaded; that is fine. It returns
		// before the old job is gone, and a bootstrap while it is still
		// there fails with "5: Input/output error" (measured on macOS 26,
		// replacing a running relay), so wait for it to go first.
		s.R.Run(ctx, "launchctl", "bootout", s.target())
		s.awaitGone(ctx, launchdStopWait)
		if err := s.run(ctx, "launchctl", "enable", s.target()); err != nil {
			return s.Status(ctx), err
		}
		if err := s.bootstrap(ctx, path); err != nil {
			return s.Status(ctx), err
		}
		return s.awaitRunning(ctx, launchdStartWait), nil
	}
	steps := [][]string{
		{"systemctl", "--user", "daemon-reload"},
		{"systemctl", "--user", "enable", Unit},
		{"systemctl", "--user", "restart", Unit},
	}
	for _, st := range steps {
		if err := s.run(ctx, st[0], st[1:]...); err != nil {
			return s.Status(ctx), err
		}
	}
	return s.Status(ctx), nil
}

// launchdStopWait is how long Install waits for a booted-out job to leave
// launchd: the plist's ExitTimeOut, after which launchd kills it.
var launchdStopWait = 10 * time.Second

// bootstrapTries and bootstrapRetry: a bootstrap that still meets the old
// job is tried again a moment later.
var (
	bootstrapTries = 3
	bootstrapRetry = 500 * time.Millisecond
)

// awaitGone waits until launchd no longer knows the job, or `wait` is over.
func (s *Service) awaitGone(ctx context.Context, wait time.Duration) {
	deadline := time.Now().Add(wait)
	for s.R.Run(ctx, "launchctl", "print", s.target()).Err == nil && time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (s *Service) bootstrap(ctx context.Context, path string) error {
	var err error
	for try := 0; try < bootstrapTries; try++ {
		if try > 0 {
			select {
			case <-ctx.Done():
				return err
			case <-time.After(bootstrapRetry):
			}
		}
		if err = s.run(ctx, "launchctl", "bootstrap", s.domain(), path); err == nil {
			return nil
		}
	}
	return err
}

// launchdStartWait is how long Install waits for launchd to start the job.
// `launchctl bootstrap` returns before the process runs: on macOS 26 the
// status read straight after it said "running false", a moment before the
// job was up (measured 2026-11-29). systemctl restart waits by itself.
var launchdStartWait = 3 * time.Second

// awaitRunning reads the status until it says running or `wait` is over.
func (s *Service) awaitRunning(ctx context.Context, wait time.Duration) Status {
	deadline := time.Now().Add(wait)
	for {
		st := s.Status(ctx)
		if st.Running || !time.Now().Before(deadline) {
			return st
		}
		select {
		case <-ctx.Done():
			return st
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Uninstall stops and disables the service and removes its file.
func (s *Service) Uninstall(ctx context.Context) (Status, error) {
	if _, err := s.manager(); err != nil {
		return Status{}, err
	}
	if s.GOOS == "windows" {
		return s.uninstallTask(ctx)
	}
	if s.GOOS == "darwin" {
		s.R.Run(ctx, "launchctl", "bootout", s.target())
	} else {
		s.R.Run(ctx, "systemctl", "--user", "disable", "--now", Unit)
	}
	if err := os.Remove(s.UnitPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return s.Status(ctx), err
	}
	if s.GOOS != "darwin" {
		if err := s.run(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
			return s.Status(ctx), err
		}
	}
	return s.Status(ctx), nil
}

// Status reports the service's state. Errors from the manager read as
// false, so a missing systemd still answers.
func (s *Service) Status(ctx context.Context) Status {
	m, _ := s.manager()
	st := Status{Manager: m, UnitPath: s.UnitPath()}
	if s.GOOS == "windows" {
		s.taskStatus(ctx, &st)
		return st
	}
	if _, err := os.Stat(st.UnitPath); err == nil {
		st.Installed = true
	}
	switch s.GOOS {
	case "darwin":
		res := s.R.Run(ctx, "launchctl", "print", s.target())
		st.Enabled = res.Err == nil
		st.Running = res.Err == nil && strings.Contains(string(res.Stdout), "state = running")
	case "linux":
		st.Enabled = strings.TrimSpace(string(s.R.Run(ctx, "systemctl", "--user", "is-enabled", Unit).Stdout)) == "enabled"
		st.Running = strings.TrimSpace(string(s.R.Run(ctx, "systemctl", "--user", "is-active", Unit).Stdout)) == "active"
		res := s.R.Run(ctx, "loginctl", "show-user", s.User, "-p", "Linger")
		if res.Err == nil {
			v := strings.TrimSpace(string(res.Stdout)) == "Linger=yes"
			st.Linger = &v
		}
	}
	return st
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
