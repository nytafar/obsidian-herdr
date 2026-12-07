// Package config finds the relay's directory, reads config.toml, and names
// the control socket.
//
// The directory is ~/.config/gjetr-relay on Linux, macOS and Windows alike
// (%USERPROFILE%\.config\gjetr-relay), or $GJETR_RELAY_HOME when set (tests,
// and a second relay on one host).
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"

	"github.com/BurntSushi/toml"
)

// EnvHome overrides the config directory.
const EnvHome = "GJETR_RELAY_HOME"

// EnvSocket overrides the control socket's path.
const EnvSocket = "GJETR_RELAY_SOCKET"

// DefaultPort is the listener's default port.
const DefaultPort = 18765

// Config is config.toml. Zero values take the defaults.
type Config struct {
	Port                 int    `toml:"port"`
	HCPath               string `toml:"hc_path"`
	HTTPSPort            int    `toml:"https_port"`
	MaxSessions          int    `toml:"max_sessions"`
	MaxSessionsPerDevice int    `toml:"max_sessions_per_device"`

	// Protocol 2 (the relay v2 spec, sections 5 and 6).
	// TranscriptRoots are the folders the relay reads transcripts under;
	// empty means the agents' own session folders.
	TranscriptRoots []string `toml:"transcript_roots"`
	// Compression and Early are on unless written false.
	Compression *bool `toml:"compression"`
	Early       *bool `toml:"early"`

	// HTTPSPortSet: https_port was written, not taken from port.
	HTTPSPortSet bool `toml:"-"`
}

// CompressionOn reports whether control bodies may be deflated.
func (c Config) CompressionOn() bool { return c.Compression == nil || *c.Compression }

// EarlyOn reports whether a message 1's early block is run.
func (c Config) EarlyOn() bool { return c.Early == nil || *c.Early }

// FileName is the config file's name in the directory.
const FileName = "config.toml"

// Dir returns the config directory.
func Dir() (string, error) {
	if d := os.Getenv(EnvHome); d != "" {
		return filepath.Abs(d)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "gjetr-relay"), nil
}

// Load reads dir/config.toml; a missing file gives the defaults.
func Load(dir string) (Config, error) {
	var c Config
	md, err := toml.DecodeFile(filepath.Join(dir, FileName), &c)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return c, err
	}
	if err == nil {
		if und := md.Undecoded(); len(und) > 0 {
			fmt.Fprintf(os.Stderr, "gjetr-relay: %s: ignoring unknown key %s\n", FileName, und[0])
		}
	}
	c.fill()
	return c, c.validate()
}

func (c *Config) fill() {
	if c.Port == 0 {
		c.Port = DefaultPort
	}
	c.HTTPSPortSet = c.HTTPSPort != 0
	if c.HTTPSPort == 0 {
		c.HTTPSPort = c.Port
	}
	if c.MaxSessions == 0 {
		c.MaxSessions = 8
	}
	if c.MaxSessionsPerDevice == 0 {
		c.MaxSessionsPerDevice = 4
	}
}

func (c *Config) validate() error {
	if err := ValidPort(c.Port); err != nil {
		return fmt.Errorf("port: %w", err)
	}
	if err := ValidPort(c.HTTPSPort); err != nil {
		return fmt.Errorf("https_port: %w", err)
	}
	if c.MaxSessions < 1 || c.MaxSessionsPerDevice < 1 {
		return errors.New("session limits must be at least 1")
	}
	for _, r := range c.TranscriptRoots {
		if !filepath.IsAbs(r) {
			return fmt.Errorf("transcript_roots: %q is not an absolute path", r)
		}
	}
	return nil
}

// ValidPort checks a TCP port number.
func ValidPort(p int) error {
	if p < 1 || p > 65535 {
		return errors.New("not between 1 and 65535: " + strconv.Itoa(p))
	}
	return nil
}

// ControlSocket returns the control socket's path: $GJETR_RELAY_SOCKET; or
// dir/control.sock when $GJETR_RELAY_HOME is set (so a second relay, or a
// test, never meets the default one) and on macOS; or on Linux
// $XDG_RUNTIME_DIR/gjetr-relay.sock, falling back to /run/user/<uid> when the
// variable is missing, as in some SSH sessions, and to the config directory
// when neither exists. On Windows it is a named pipe instead (see
// platformSocket); $GJETR_RELAY_SOCKET still wins, a pipe name or a path the
// control transport turns into one.
func ControlSocket(dir string) string {
	if s := os.Getenv(EnvSocket); s != "" {
		return s
	}
	if name, ok := platformSocket(dir, os.Getenv(EnvHome) != ""); ok {
		return name
	}
	if runtime.GOOS == "darwin" || os.Getenv(EnvHome) != "" {
		return filepath.Join(dir, "control.sock")
	}
	if x := os.Getenv("XDG_RUNTIME_DIR"); x != "" {
		return filepath.Join(x, "gjetr-relay.sock")
	}
	run := filepath.Join("/run/user", strconv.Itoa(os.Getuid()))
	if st, err := os.Stat(run); err == nil && st.IsDir() {
		return filepath.Join(run, "gjetr-relay.sock")
	}
	return filepath.Join(dir, "control.sock")
}
