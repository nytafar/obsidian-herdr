// Package runner runs the external commands the CLI uses (tailscale,
// systemctl, loginctl, launchctl, hc --version), so tests can replace them
// with fakes and check the exact argv instead of running anything.
package runner

import (
	"bytes"
	"context"
	"os/exec"
	"strings"
	"time"
)

// Result is one finished command.
type Result struct {
	Stdout, Stderr []byte
	// Err is nil on exit 0; an *exec.ExitError for a non-zero exit; any
	// other error when the command could not run.
	Err error
}

// Output returns stdout and stderr together, trimmed, for messages.
func (r Result) Output() string {
	return strings.TrimSpace(string(r.Stdout) + "\n" + string(r.Stderr))
}

// Runner runs commands directly, with no shell.
type Runner interface {
	Run(ctx context.Context, name string, args ...string) Result
	LookPath(name string) (string, error)
}

// Exec is the real runner. Every command gets a 30 s ceiling.
type Exec struct{}

// Run runs name with args.
func (Exec) Run(ctx context.Context, name string, args ...string) Result {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	return Result{Stdout: out.Bytes(), Stderr: errb.Bytes(), Err: err}
}

// LookPath is exec.LookPath.
func (Exec) LookPath(name string) (string, error) { return exec.LookPath(name) }
