package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode/utf16"
)

// TaskName is the Task Scheduler task, in the library's root folder.
const TaskName = "gjetr-relay"

// taskPath is the task as UnitPath reports it.
const taskPath = `\` + TaskName

// conhost runs the daemon with no window: a console program started by a
// logon task otherwise opens a console window (on Windows 11, a terminal
// tab) for as long as it runs. `--headless` is the mode ConPTY starts
// conhost in; Task Scheduler expands %SystemRoot%.
const conhost = `%SystemRoot%\System32\conhost.exe`

// windowsArg quotes one argument for a Windows command line the way
// CommandLineToArgvW reads it back (syscall.EscapeArg, which exists only in
// Windows builds).
func windowsArg(s string) string {
	if s == "" {
		return `""`
	}
	if !strings.ContainsAny(s, " \t\"") {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	slashes := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '\\':
			slashes++
		case '"':
			b.WriteString(strings.Repeat(`\`, slashes*2+1))
			slashes = 0
		default:
			b.WriteString(strings.Repeat(`\`, slashes))
			slashes = 0
		}
		if c != '\\' {
			b.WriteByte(c)
		}
	}
	b.WriteString(strings.Repeat(`\`, slashes*2))
	b.WriteByte('"')
	return b.String()
}

// TaskArgs is the task's command line after conhost.
func (s *Service) TaskArgs() string {
	args := []string{"--headless", windowsArg(s.Exe), "serve"}
	// Task Scheduler has no environment setting; serve takes the one
	// variable the service passes as a flag instead.
	if home := s.Env["GJETR_RELAY_HOME"]; home != "" {
		args = append(args, "--home", windowsArg(home))
	}
	if s.LogPath != "" {
		args = append(args, "--log", windowsArg(s.LogPath))
	}
	return strings.Join(args, " ")
}

// TaskXML is the Task Scheduler definition: at this user's logon, as this
// user unelevated and only while they are logged on (the LaunchAgent's
// gui domain on macOS), no time limit, restarted on failure, never two at
// once.
func (s *Service) TaskXML() string {
	who := xmlEscape(s.SID)
	if who == "" {
		who = xmlEscape(s.User)
	}
	return `<?xml version="1.0" encoding="UTF-16"?>
<!-- Written by gjetr-relay service install. Run it again rather than editing. -->
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Gjetr relay (herdr-core for Gjetr on a phone)</Description>
    <URI>` + taskPath + `</URI>` + s.taskSecurity() + `
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>` + who + `</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>` + who + `</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>10</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>` + xmlEscape(conhost) + `</Command>
      <Arguments>` + xmlEscape(s.TaskArgs()) + `</Arguments>
    </Exec>
  </Actions>
</Task>
`
}

// taskSecurity is the task's own security descriptor: full control for the
// user as well as Administrators and SYSTEM. Registered from an elevated
// session (SSH as an administrator) a task is otherwise owned by
// Administrators with read only for the user, and the user's next, unelevated
// service install (Gjetr's checklist) is refused (measured on Windows 11).
// The user owns the binary the task runs anyway, so this grants nothing new.
func (s *Service) taskSecurity() string {
	if s.SID == "" {
		return ""
	}
	return "\n    <SecurityDescriptor>D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;" + xmlEscape(s.SID) + ")</SecurityDescriptor>"
}

// utf16File is text as schtasks /XML wants it: UTF-16LE with a BOM, CRLF.
func utf16File(text string) []byte {
	text = strings.ReplaceAll(text, "\n", "\r\n")
	u := utf16.Encode([]rune(text))
	out := make([]byte, 2, 2+2*len(u))
	out[0], out[1] = 0xFF, 0xFE
	for _, c := range u {
		out = append(out, byte(c), byte(c>>8))
	}
	return out
}

// taskStopWait is how long Install waits for a stopped daemon to go, and
// taskStartWait for the started one to answer.
var (
	taskStopWait  = 10 * time.Second
	taskStartWait = 5 * time.Second
)

// stopTask stops the daemon the task runs, if one answers: over its control
// socket, so it closes its sessions with 4020 as on SIGTERM. That is the only
// way: `schtasks /End` ends the task's own process, conhost, and leaves the
// relay under it running (measured on Windows 11), so it is run only to
// settle the task's state. A daemon that answers and does not stop is an
// error, rather than a second relay started beside it.
func (s *Service) stopTask(ctx context.Context) error {
	var err error
	if s.StopDaemon != nil {
		err = s.StopDaemon(ctx, taskStopWait)
	}
	s.R.Run(ctx, "schtasks", "/End", "/TN", TaskName)
	if err != nil {
		return fmt.Errorf("the running relay did not stop (%v); end gjetr-relay.exe in Task Manager, then run this again", err)
	}
	return nil
}

func (s *Service) installTask(ctx context.Context) (Status, error) {
	if s.SID == "" && s.User == "" {
		return Status{}, errors.New("no user to run the task as")
	}
	f, err := os.CreateTemp("", "gjetr-relay-task-*.xml")
	if err != nil {
		return Status{}, err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(utf16File(s.TaskXML())); err != nil {
		f.Close()
		return Status{}, err
	}
	if err := f.Close(); err != nil {
		return Status{}, err
	}
	// Register first: replacing the definition leaves a running relay
	// running, so a refusal here leaves things as they were.
	if err := s.run(ctx, "schtasks", "/Create", "/TN", TaskName, "/XML", f.Name(), "/F"); err != nil {
		return s.Status(ctx), err
	}
	if err := s.stopTask(ctx); err != nil {
		return s.Status(ctx), err
	}
	// install.ps1 moves a running binary aside to gjetr-relay.exe.old so
	// the new one can take its name; now that it has stopped, it can go.
	os.Remove(s.Exe + ".old") //nolint:errcheck
	if err := s.run(ctx, "schtasks", "/Run", "/TN", TaskName); err != nil {
		return s.Status(ctx), err
	}
	return s.awaitRunning(ctx, taskStartWait), nil
}

func (s *Service) uninstallTask(ctx context.Context) (Status, error) {
	if err := s.stopTask(ctx); err != nil {
		return s.Status(ctx), err
	}
	if s.R.Run(ctx, "schtasks", "/Query", "/TN", TaskName).Err == nil {
		if err := s.run(ctx, "schtasks", "/Delete", "/TN", TaskName, "/F"); err != nil {
			return s.Status(ctx), err
		}
	}
	return s.Status(ctx), nil
}

// taskStatus: installed when the task exists; enabled unless its
// definition says false (schtasks prints the XML, sometimes as UTF-16);
// running when the daemon answers on its control socket, which says more
// than the task's state and reads the same in every Windows language.
func (s *Service) taskStatus(ctx context.Context, st *Status) {
	res := s.R.Run(ctx, "schtasks", "/Query", "/TN", TaskName, "/XML")
	st.Installed = res.Err == nil
	text := strings.ReplaceAll(string(res.Stdout), "\x00", "")
	st.Enabled = st.Installed && strings.Contains(text, "<Task") && !strings.Contains(text, "<Enabled>false</Enabled>")
	st.Running = s.DaemonRunning != nil && s.DaemonRunning()
}
