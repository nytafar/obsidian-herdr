//go:build !windows

package config

// platformSocket: Linux and macOS take the paths ControlSocket gives.
func platformSocket(string, bool) (string, bool) { return "", false }
