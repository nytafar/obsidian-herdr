//go:build !windows

package main

import "testing"

// holdAsRunning: only Windows refuses to write over a running program.
func holdAsRunning(*testing.T, string) func() { return func() {} }
