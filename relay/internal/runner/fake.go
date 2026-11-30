package runner

import (
	"context"
	"errors"
	"os/exec"
	"strings"
	"sync"
)

// Fake records every command and answers from a table, for tests. Keys are
// the argv joined by spaces, without the binary's directory. A command with
// no answer fails as if it exited 1.
type Fake struct {
	mu      sync.Mutex
	Answers map[string]Result
	Paths   map[string]string // LookPath answers; missing means not found
	Calls   [][]string
	// Func, when set, answers first; ok false falls through to Answers.
	Func func(argv []string) (r Result, ok bool)
}

// ExitErr is a stand-in non-zero exit.
var ExitErr = &exec.ExitError{}

// Run records the call and returns its answer.
func (f *Fake) Run(_ context.Context, name string, args ...string) Result {
	f.mu.Lock()
	defer f.mu.Unlock()
	argv := append([]string{base(name)}, args...)
	f.Calls = append(f.Calls, argv)
	if f.Func != nil {
		if r, ok := f.Func(argv); ok {
			return r
		}
	}
	if r, ok := f.Answers[strings.Join(argv, " ")]; ok {
		return r
	}
	return Result{Err: ExitErr, Stderr: []byte("fake: no answer for " + strings.Join(argv, " "))}
}

// LookPath answers from Paths.
func (f *Fake) LookPath(name string) (string, error) {
	if p, ok := f.Paths[name]; ok {
		return p, nil
	}
	return "", errors.New("not found")
}

// Joined returns every call as one string each.
func (f *Fake) Joined() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.Calls))
	for i, c := range f.Calls {
		out[i] = strings.Join(c, " ")
	}
	return out
}

func base(p string) string {
	if i := strings.LastIndexAny(p, `/\`); i >= 0 {
		return p[i+1:]
	}
	return p
}

// OK is a successful result with stdout.
func OK(stdout string) Result { return Result{Stdout: []byte(stdout)} }

// Fail is a failed result with stderr.
func Fail(stderr string) Result { return Result{Err: ExitErr, Stderr: []byte(stderr)} }
