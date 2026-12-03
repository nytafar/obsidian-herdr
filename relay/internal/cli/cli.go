// Package cli is gjetr-relay's command line. Every command takes --json for
// the desktop: one JSON object on stdout and exit 0, or exit 1 with
// {"error":{"code","message"}} on stdout (pair --wait prints NDJSON).
// Without --json the output is for a person and errors go to stderr.
package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/nytafar/obsidian-herdr/relay/internal/config"
	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/hcfind"
	"github.com/nytafar/obsidian-herdr/relay/internal/invites"
	"github.com/nytafar/obsidian-herdr/relay/internal/keys"
	"github.com/nytafar/obsidian-herdr/relay/internal/relay"
	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
	"github.com/nytafar/obsidian-herdr/relay/internal/tails"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// Env is everything the CLI takes from the outside world, so tests can
// replace it.
type Env struct {
	Stdout, Stderr io.Writer
	// Stdin is read only by pair --wait --watch-stdin; nil never closes.
	Stdin io.Reader
	R     runner.Runner
	GOOS  string
	Home  string
	Exe   string
	UID   int
	User  string
	// SID is the user's SID on Windows, empty elsewhere.
	SID      string
	Hostname string
	Version  string
}

const usage = `gjetr-relay: lets Gjetr on a phone reach herdr-core on this host.

Usage:
  gjetr-relay serve [--port N] [--home <dir>] [--log <file>]
  gjetr-relay status
  gjetr-relay pair --name <device> [--runtime <id>] [--host-label <l>] [--url <wss url>]
                   [--vault-path <dir>] [--space <name>] [--wait [--watch-stdin]]
  gjetr-relay devices
  gjetr-relay revoke <id>
  gjetr-relay service install|uninstall|status
  gjetr-relay tailscale status|setup|remove [--https N]
  gjetr-relay doctor
  gjetr-relay version

Every command takes --json. The config directory is ~/.config/gjetr-relay,
or $GJETR_RELAY_HOME.
`

type out struct {
	json bool
	env  Env
}

// emit prints v as JSON, or calls human.
func (o out) emit(v any, human func(w io.Writer)) int {
	if o.json {
		enc := json.NewEncoder(o.env.Stdout)
		enc.SetEscapeHTML(false) // keep & in the link as &
		enc.Encode(v)            //nolint:errcheck
		return 0
	}
	human(o.env.Stdout)
	return 0
}

type cliError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (o out) fail(code, msg string) int {
	if o.json {
		b, _ := json.Marshal(map[string]cliError{"error": {Code: code, Message: msg}})
		fmt.Fprintln(o.env.Stdout, string(b))
	} else {
		fmt.Fprintf(o.env.Stderr, "gjetr-relay: %s\n", msg)
	}
	return 1
}

// parse runs fs over args with flags and positionals in any order.
func parse(fs *flag.FlagSet, args []string) ([]string, error) {
	fs.SetOutput(io.Discard)
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		args = fs.Args()
		if len(args) == 0 {
			return pos, nil
		}
		pos = append(pos, args[0])
		args = args[1:]
	}
}

// Run runs the CLI and returns the exit code.
func Run(args []string, env Env) int {
	o := out{env: env}
	var rest []string
	for _, a := range args {
		if a == "--json" || a == "-json" {
			o.json = true
			continue
		}
		rest = append(rest, a)
	}
	if len(rest) == 0 {
		fmt.Fprint(env.Stderr, usage)
		return 2
	}
	cmd, args := rest[0], rest[1:]
	switch cmd {
	case "version", "--version", "-v":
		return o.emit(relay.StatusBody{Relay: "gjetr-relay", Version: env.Version, Protocols: wire.Protocols}, func(w io.Writer) {
			fmt.Fprintf(w, "gjetr-relay %s (protocols 1 and 2)\n", env.Version)
		})
	case "serve":
		return serve(o, args)
	case "status":
		return status(o)
	case "pair":
		return pair(o, args)
	case "devices":
		return listDevices(o)
	case "revoke":
		return revoke(o, args)
	case "service":
		return serviceCmd(o, args)
	case "tailscale":
		return tailscaleCmd(o, args)
	case "doctor":
		return doctor(o)
	case "help", "-h", "--help":
		fmt.Fprint(env.Stdout, usage)
		return 0
	}
	return o.fail("bad_usage", "unknown command "+strconv.Quote(cmd)+"; run gjetr-relay help")
}

// loadConfig returns the directory and config, or an error already printed.
func loadConfig(o out) (string, config.Config, int) {
	dir, err := config.Dir()
	if err != nil {
		return "", config.Config{}, o.fail("config", err.Error())
	}
	cfg, err := config.Load(dir)
	if err != nil {
		return "", config.Config{}, o.fail("config", err.Error())
	}
	return dir, cfg, 0
}

func serve(o out, args []string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	port := fs.Int("port", 0, "")
	// --home is $GJETR_RELAY_HOME as a flag, for the Windows task, which
	// cannot set an environment.
	home := fs.String("home", "", "")
	// --log appends the log to a file instead of stderr: the Windows task
	// runs with no console to read, as launchd's StandardErrorPath on macOS.
	logPath := fs.String("log", "", "")
	if _, err := parse(fs, args); err != nil {
		return o.fail("bad_usage", err.Error())
	}
	if *home != "" {
		os.Setenv(config.EnvHome, *home) //nolint:errcheck
	}
	logTo := o.env.Stderr
	if *logPath != "" {
		f, err := openLog(*logPath)
		if err != nil {
			return o.fail("log", err.Error())
		}
		defer f.Close()
		logTo = f
		// A failure to start goes there too: under the Windows task nobody
		// reads stderr (measured: a relay refused its squatted pipe name and
		// the log said nothing).
		o.env.Stderr = f
	}
	dir, cfg, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	if *port != 0 {
		if err := config.ValidPort(*port); err != nil {
			return o.fail("bad_usage", "--port: "+err.Error())
		}
		cfg.Port = *port
	}
	log := slog.New(slog.NewTextHandler(logTo, nil))
	static, err := keys.LoadOrCreate(dir)
	if err != nil {
		return o.fail("key", err.Error())
	}
	if keys.Insecure(dir) {
		// Whoever reads the key can pose as this relay to every paired
		// phone: tighten it, and refuse to serve if that fails.
		path := filepath.Join(dir, keys.FileName)
		if err := keys.MakePrivate(dir); err != nil || keys.Insecure(dir) {
			return o.fail("key", "relay.key is readable by others and could not be made private: "+keys.FixCommand(dir))
		}
		log.Warn("relay.key was readable by others; made it private", "path", path)
	}
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(cfg.Port)))
	if err != nil {
		return o.fail("listen", err.Error())
	}
	sock := config.ControlSocket(dir)
	cln, err := relay.ListenControl(sock)
	if err != nil {
		ln.Close()
		return o.fail("control_socket", err.Error())
	}
	// The transcripts the relay reads itself (protocol 2): the agents' own
	// session folders unless the config names others. Without a reader the
	// relay still serves; phones then read through hc.
	roots := cfg.TranscriptRoots
	if len(roots) == 0 {
		roots = tails.DefaultRoots(o.env.Home, os.Getenv)
	}
	var reader relay.Tails
	if svc, err := tails.New(tails.Config{Roots: roots}); err != nil {
		log.Warn("transcripts are not served by the relay", "err", err)
	} else {
		defer svc.Close() //nolint:errcheck
		reader = relay.ServeTails(svc)
	}
	srv := &relay.Server{
		Static:        static,
		Devices:       devices.Open(dir),
		Invites:       invites.NewBook(),
		Version:       o.env.Version,
		Port:          cfg.Port,
		MaxSessions:   cfg.MaxSessions,
		MaxPerDev:     cfg.MaxSessionsPerDevice,
		Tails:         reader,
		NoCompression: !cfg.CompressionOn(),
		NoEarly:       !cfg.EarlyOn(),
		Log:           log,
		FindHC: func() (string, error) {
			return hcfind.Find(cfg.HCPath, exec.LookPath, o.env.Home)
		},
	}
	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, shutdown := context.WithCancel(sigCtx)
	defer shutdown()
	srv.Shutdown = shutdown
	go srv.ServeControl(ctx, cln)
	log.Info("listening", "addr", ln.Addr().String(), "version", o.env.Version, "public_key", wire.EncodeKey(static.Public), "control", sock)
	if err := srv.Serve(ctx, ln); err != nil {
		return o.fail("serve", err.Error())
	}
	log.Info("stopped")
	return 0
}

// logKeep is how large a log file grows before serve moves it to .1 at its
// next start, so a relay that runs for months keeps two files at most.
const logKeep = 10 << 20

// openLog opens path for appending, making its folder; a file past logKeep
// is moved to path.1 first.
func openLog(path string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if st, err := os.Stat(path); err == nil && st.Size() > logKeep {
		os.Rename(path, path+".1") //nolint:errcheck
	}
	return os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
}

// isNotRunning reports the control client's "nobody there".
func isNotRunning(err error) bool { return err != nil && errors.Is(err, errNotRunning) }

func shortHost(h string) string {
	if i := strings.IndexByte(h, '.'); i > 0 {
		return h[:i]
	}
	return h
}

// DefaultEnv is the real environment.
func DefaultEnv(version string) Env {
	home, _ := os.UserHomeDir()
	exe, _ := os.Executable()
	host, _ := os.Hostname()
	return Env{
		Stdin: os.Stdin, Stdout: os.Stdout, Stderr: os.Stderr, R: runner.Exec{}, GOOS: goos(),
		Home: home, Exe: exe, UID: os.Getuid(), User: currentUser(), SID: userSID(), Hostname: host, Version: version,
	}
}
