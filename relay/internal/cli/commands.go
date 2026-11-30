package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/config"
	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/hcfind"
	"github.com/nytafar/obsidian-herdr/relay/internal/invites"
	"github.com/nytafar/obsidian-herdr/relay/internal/keys"
	"github.com/nytafar/obsidian-herdr/relay/internal/service"
	"github.com/nytafar/obsidian-herdr/relay/internal/tailscale"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

var errNotRunning = control.ErrNotRunning

func goos() string { return runtime.GOOS }

func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	if u := os.Getenv("USER"); u != "" {
		return u
	}
	return os.Getenv("LOGNAME")
}

// ts publishes local, the port the relay listens on (see listenPort), on
// https: the --https given now, else the config's https_port, else local.
// Without --https, another HTTPS port already serving local counts too.
func (o out) ts(cfg config.Config, https, local int) *tailscale.Tailscale {
	discover := https == 0
	if https == 0 {
		https = cfg.HTTPSPort
		if !cfg.HTTPSPortSet {
			https = local
		}
	}
	return &tailscale.Tailscale{R: o.env.R, GOOS: o.env.GOOS, UID: o.env.UID, User: o.env.User, LocalPort: local, HTTPSPort: https, Discover: discover}
}

// listenPort is the port the running daemon listens on, which `serve
// --port` can make other than the config's; the config's when none answers.
func listenPort(dir string, cfg config.Config) int {
	if res, err := control.Call(config.ControlSocket(dir), control.Request{Op: control.OpStatus}); err == nil && res.Port != 0 {
		return res.Port
	}
	return cfg.Port
}

func (o out) svc(dir string) *service.Service {
	s := &service.Service{R: o.env.R, GOOS: o.env.GOOS, Home: o.env.Home, Exe: o.env.Exe, UID: o.env.UID, User: o.env.User}
	if os.Getenv(config.EnvHome) != "" {
		s.Env = map[string]string{config.EnvHome: dir}
	}
	if o.env.GOOS == "windows" {
		sock := config.ControlSocket(dir)
		s.SID = o.env.SID
		s.LogPath = windowsLogPath(o.env.Home)
		s.DaemonRunning = func() bool {
			_, err := control.Call(sock, control.Request{Op: control.OpStatus})
			return err == nil
		}
		s.StopDaemon = func(ctx context.Context, wait time.Duration) error { return stopDaemon(ctx, sock, wait) }
	}
	return s
}

// windowsLogPath is the Windows service's log:
// %LOCALAPPDATA%\gjetr-relay\gjetr-relay.log.
func windowsLogPath(home string) string {
	local := os.Getenv("LOCALAPPDATA")
	if local == "" {
		local = filepath.Join(home, "AppData", "Local")
	}
	return filepath.Join(local, "gjetr-relay", "gjetr-relay.log")
}

// stopDaemon asks the daemon on sock to stop and waits up to wait for its
// control socket to go. Nobody answering is not an error.
func stopDaemon(ctx context.Context, sock string, wait time.Duration) error {
	if _, err := control.Call(sock, control.Request{Op: control.OpStop}); err != nil {
		if isNotRunning(err) {
			return nil
		}
		return err
	}
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		if _, err := control.Call(sock, control.Request{Op: control.OpStatus}); isNotRunning(err) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	return errors.New("the daemon did not stop within " + wait.String())
}

// ---- status

type hcOut struct {
	Found   bool    `json:"found"`
	Path    string  `json:"path"`
	Version *string `json:"version"`
	Error   *string `json:"error"`
}

type statusOut struct {
	Version   string           `json:"version"`
	Running   bool             `json:"running"`
	Port      int              `json:"port"`
	PublicKey *string          `json:"public_key"`
	HC        hcOut            `json:"hc"`
	Tailscale tailscale.Status `json:"tailscale"`
	Devices   struct {
		Total  int `json:"total"`
		Active int `json:"active"`
	} `json:"devices"`
	Sessions *int `json:"sessions"`
	// DaemonVersion is what the running daemon says it is, which after an
	// upgrade can be older than Version, this binary's, until the service
	// restarts; null when no daemon answers.
	DaemonVersion *string `json:"daemon_version"`
}

func strp(s string) *string { return &s }

// stale: the daemon runs another version than this binary, as after an
// upgrade before the service restarts.
func (st statusOut) stale() bool {
	return st.DaemonVersion != nil && *st.DaemonVersion != st.Version
}

func (o out) gather(dir string, cfg config.Config) (statusOut, error) {
	var st statusOut
	st.Version = o.env.Version
	st.Port = cfg.Port
	if k, err := keys.Load(dir); err == nil {
		st.PublicKey = strp(wire.EncodeKey(k.Public))
	}
	if p, err := hcfind.Find(cfg.HCPath, o.env.R.LookPath, o.env.Home); err != nil {
		st.HC.Error = strp(err.Error())
	} else {
		st.HC.Found, st.HC.Path = true, p
		if v, err := hcfind.Version(o.env.R, p); err != nil {
			st.HC.Error = strp(err.Error())
		} else {
			st.HC.Version = strp(v)
		}
	}
	// The daemon first: it says which port it listens on, which is the one
	// to look for on the tailnet.
	res, cerr := control.Call(config.ControlSocket(dir), control.Request{Op: control.OpStatus})
	if cerr == nil {
		st.Running = true
		st.Sessions = &res.Sessions
		if res.Version != "" {
			st.DaemonVersion = strp(res.Version)
		}
		if res.Port != 0 {
			st.Port = res.Port
		}
	}
	st.Tailscale = o.ts(cfg, 0, st.Port).Status(context.Background())
	list, err := devices.Open(dir).List()
	if err != nil {
		return st, err
	}
	for _, d := range list {
		st.Devices.Total++
		if !d.Revoked() {
			st.Devices.Active++
		}
	}
	if cerr != nil && !isNotRunning(cerr) {
		return st, fmt.Errorf("control socket: %w", cerr)
	}
	return st, nil
}

func status(o out) int {
	dir, cfg, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	st, err := o.gather(dir, cfg)
	if err != nil {
		return o.fail("status", err.Error())
	}
	return o.emit(st, func(w io.Writer) {
		if st.Running {
			fmt.Fprintf(w, "gjetr-relay %s: running on 127.0.0.1:%d, %d session(s)\n", st.Version, st.Port, *st.Sessions)
		} else {
			fmt.Fprintf(w, "gjetr-relay %s: not running (port %d)\n", st.Version, st.Port)
		}
		switch {
		case st.HC.Found && st.HC.Version != nil:
			fmt.Fprintf(w, "hc: %s (%s)\n", st.HC.Path, *st.HC.Version)
		case st.HC.Found:
			fmt.Fprintf(w, "hc: %s (%s)\n", st.HC.Path, *st.HC.Error)
		default:
			fmt.Fprintf(w, "hc: %s\n", *st.HC.Error)
		}
		if st.Tailscale.URL != nil {
			fmt.Fprintf(w, "tailscale: published at %s\n", *st.Tailscale.URL)
		} else if f := st.Tailscale.FirstFailure(); f != nil {
			fmt.Fprintf(w, "tailscale: %s\n", f.Message)
		} else {
			fmt.Fprintln(w, "tailscale: not published (gjetr-relay tailscale setup)")
		}
		fmt.Fprintf(w, "devices: %d (%d active)\n", st.Devices.Total, st.Devices.Active)
	})
}

// ---- pair

// LinkHost is what a pairing link tells the phone about the host beyond the
// relay itself (ADR-0015): the runtime it pairs for, the host's short name,
// the vault's folder on the host and the herdr-core space. Empty fields are
// left out of the link, the host label excepted.
type LinkHost struct {
	RuntimeID, HostLabel, VaultPath, Space string
}

// PairLink builds the obsidian://gjetr-pair link (spec section 3). Values
// are percent-encoded with %20 for spaces, never '+'.
func PairLink(relayURL, pub, secret, name string, host LinkHost) string {
	esc := func(s string) string { return strings.ReplaceAll(url.QueryEscape(s), "+", "%20") }
	var b strings.Builder
	b.WriteString("obsidian://gjetr-pair?v=1")
	b.WriteString("&u=" + esc(relayURL))
	b.WriteString("&k=" + esc(pub))
	b.WriteString("&s=" + esc(secret))
	b.WriteString("&n=" + esc(name))
	if host.RuntimeID != "" {
		b.WriteString("&r=" + esc(host.RuntimeID))
	}
	b.WriteString("&h=" + esc(host.HostLabel))
	if host.VaultPath != "" {
		b.WriteString("&p=" + esc(host.VaultPath))
	}
	if host.Space != "" {
		b.WriteString("&w=" + esc(host.Space))
	}
	return b.String()
}

// Output shapes, in the field order of spec section 8.

type pairedOut struct {
	Event  string                  `json:"event"`
	Device *control.DeviceSessions `json:"device,omitempty"`
}

type devicesOut struct {
	Devices []control.DeviceSessions `json:"devices"`
}

type revokeOut struct {
	Device        control.DeviceSessions `json:"device"`
	SessionsEnded int                    `json:"sessions_ended"`
}

type doctorOut struct {
	OK     bool          `json:"ok"`
	Checks []doctorCheck `json:"checks"`
}

type inviteOut struct {
	Event      string `json:"event"`
	Link       string `json:"link"`
	URL        string `json:"url"`
	PublicKey  string `json:"public_key"`
	DeviceName string `json:"device_name"`
	ExpiresAt  string `json:"expires_at"`
}

func pair(o out, args []string) int {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	name := fs.String("name", "", "")
	runtimeID := fs.String("runtime", "", "")
	hostLabel := fs.String("host-label", "", "")
	relayURL := fs.String("url", "", "")
	vaultPath := fs.String("vault-path", "", "")
	space := fs.String("space", "", "")
	wait := fs.Bool("wait", false, "")
	watchStdin := fs.Bool("watch-stdin", false, "")
	pos, err := parse(fs, args)
	if err != nil || len(pos) > 0 || (*watchStdin && !*wait) {
		return o.fail("bad_usage", "usage: gjetr-relay pair --name <device> [--runtime <id>] [--host-label <l>] [--url <wss url>] [--vault-path <dir>] [--space <name>] [--wait [--watch-stdin]]")
	}
	if !invites.ValidName(*name) {
		return o.fail("bad_usage", "--name must be 1 to 64 characters with no control characters")
	}
	dir, cfg, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	if *hostLabel == "" {
		*hostLabel = shortHost(o.env.Hostname)
	}
	if *relayURL == "" {
		st := o.ts(cfg, 0, listenPort(dir, cfg)).Status(context.Background())
		if st.URL == nil {
			return o.fail("not_published", "the relay is not published on the tailnet; run gjetr-relay tailscale setup, or pass --url")
		}
		*relayURL = *st.URL
	} else if u, err := url.Parse(*relayURL); err != nil || (u.Scheme != "wss" && u.Scheme != "ws") || u.Host == "" {
		return o.fail("bad_usage", "--url must be a ws:// or wss:// URL")
	}

	// --watch-stdin: stdin closing ends the wait and so cancels the invite.
	// The desktop passes it over ssh -T, where its cancel (killing the
	// local ssh) reaches this process only as stdin's end: there is no
	// terminal to hang up, and nothing else here would notice.
	var stop chan struct{}
	if *watchStdin && o.env.Stdin != nil {
		stop = make(chan struct{})
		go func() {
			io.Copy(io.Discard, o.env.Stdin) //nolint:errcheck
			close(stop)
		}()
	}

	sock := config.ControlSocket(dir)
	rc = 0
	err = control.StreamUntil(sock, control.Request{Op: control.OpPair, Name: *name, Wait: *wait}, stop, func(r control.Response) bool {
		switch r.Event {
		case "invite":
			inv := inviteOut{
				Event: "invite", URL: *relayURL, PublicKey: r.PublicKey, DeviceName: *name,
				ExpiresAt: r.ExpiresAt.UTC().Format(time.RFC3339),
				Link: PairLink(*relayURL, r.PublicKey, r.Secret, *name, LinkHost{
					RuntimeID: *runtimeID, HostLabel: *hostLabel, VaultPath: *vaultPath, Space: *space,
				}),
			}
			o.emit(inv, func(w io.Writer) {
				fmt.Fprintf(w, "Pairing link for %s (one use, expires %s):\n\n%s\n\n", *name, r.ExpiresAt.Local().Format("15:04:05"), inv.Link)
				if *wait {
					fmt.Fprintln(w, "Waiting for the device…")
				}
			})
			return *wait
		case "paired":
			o.emit(pairedOut{Event: "paired", Device: r.Device}, func(w io.Writer) {
				fmt.Fprintf(w, "Paired: %s (%s)\n", r.Device.Name, r.Device.ID)
			})
		case "expired":
			o.emit(pairedOut{Event: "expired"}, func(w io.Writer) {
				fmt.Fprintln(w, "The pairing link expired; run pair again for a new one.")
			})
		}
		return false
	})
	if errors.Is(err, control.ErrStopped) {
		return o.fail("cancelled", "stdin closed; the pairing link is cancelled")
	}
	if isNotRunning(err) {
		return o.fail("daemon_not_running", "the relay daemon is not running; start it with gjetr-relay service install")
	}
	var ce *control.Error
	if errors.As(err, &ce) {
		return o.fail(ce.Code, ce.Message)
	}
	if err != nil {
		return o.fail("control_socket", err.Error())
	}
	return rc
}

// ---- devices and revoke

func deviceRows(list []control.DeviceSessions) func(w io.Writer) {
	return func(w io.Writer) {
		if len(list) == 0 {
			fmt.Fprintln(w, "No devices paired.")
			return
		}
		for _, d := range list {
			state := "active"
			if d.RevokedAt != nil {
				state = "revoked " + d.RevokedAt.Local().Format("2006-01-02")
			}
			seen := "never"
			if d.LastSeen != nil {
				seen = d.LastSeen.Local().Format("2006-01-02 15:04")
			}
			fmt.Fprintf(w, "%s  %-20s paired %s  last seen %s  %s  %d session(s)\n", d.ID, d.Name, d.PairedAt.Local().Format("2006-01-02"), seen, state, d.Sessions)
		}
	}
}

func listDevices(o out) int {
	dir, _, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	var list []control.DeviceSessions
	res, err := control.Call(config.ControlSocket(dir), control.Request{Op: control.OpDevices})
	switch {
	case err == nil:
		list = res.Devices
	case isNotRunning(err):
		plain, err := devices.Open(dir).List()
		if err != nil {
			return o.fail("devices_unreadable", err.Error())
		}
		for _, d := range plain {
			list = append(list, control.DeviceSessions{Device: d})
		}
	default:
		return o.fail("control_socket", err.Error())
	}
	if list == nil {
		list = []control.DeviceSessions{}
	}
	return o.emit(devicesOut{Devices: list}, deviceRows(list))
}

func revoke(o out, args []string) int {
	fs := flag.NewFlagSet("revoke", flag.ContinueOnError)
	pos, err := parse(fs, args)
	if err != nil || len(pos) != 1 {
		return o.fail("bad_usage", "usage: gjetr-relay revoke <id>")
	}
	id := pos[0]
	dir, _, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	var dev control.DeviceSessions
	ended := 0
	res, err := control.Call(config.ControlSocket(dir), control.Request{Op: control.OpRevoke, ID: id})
	var ce *control.Error
	switch {
	case err == nil:
		dev, ended = *res.Device, res.SessionsEnded
	case errors.As(err, &ce):
		return o.fail(ce.Code, ce.Message)
	case isNotRunning(err):
		// No daemon: write the file. A daemon that starts later, or one we
		// could not reach, reads it before every handshake and ends the
		// device's sessions within seconds.
		d, err := devices.Open(dir).Revoke(id)
		if errors.Is(err, devices.ErrUnknown) {
			return o.fail("unknown_device", "no device with id "+strconv.Quote(id))
		}
		if err != nil {
			return o.fail("devices_unwritable", err.Error())
		}
		dev = control.DeviceSessions{Device: d}
	default:
		return o.fail("control_socket", err.Error())
	}
	return o.emit(revokeOut{Device: dev, SessionsEnded: ended}, func(w io.Writer) {
		fmt.Fprintf(w, "Revoked %s (%s); %d session(s) ended.\n", dev.Name, dev.ID, ended)
	})
}

// ---- service

// serviceOS: an OS with a service manager we install into.
func serviceOS(goos string) bool { return goos == "linux" || goos == "darwin" || goos == "windows" }

func serviceCmd(o out, args []string) int {
	if len(args) != 1 {
		return o.fail("bad_usage", "usage: gjetr-relay service install|uninstall|status")
	}
	dir, _, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	s := o.svc(dir)
	ctx := context.Background()
	var st service.Status
	var err error
	switch args[0] {
	case "install":
		st, err = s.Install(ctx)
	case "uninstall":
		st, err = s.Uninstall(ctx)
	case "status":
		if !serviceOS(o.env.GOOS) {
			err = service.ErrUnsupported
		} else {
			st = s.Status(ctx)
		}
	default:
		return o.fail("bad_usage", "usage: gjetr-relay service install|uninstall|status")
	}
	if errors.Is(err, service.ErrUnsupported) {
		return o.fail("unsupported", err.Error())
	}
	if err != nil {
		return o.fail("service_failed", err.Error())
	}
	return o.emit(st, func(w io.Writer) {
		fmt.Fprintf(w, "%s: %s\ninstalled %v, enabled %v, running %v\n", st.Manager, st.UnitPath, st.Installed, st.Enabled, st.Running)
		if st.Linger != nil && !*st.Linger {
			fmt.Fprintf(w, "Linger is off: the relay stops at logout and does not start at boot. To change that: sudo loginctl enable-linger %s\n", o.env.User)
		}
	})
}

// ---- tailscale

func tailscaleCmd(o out, args []string) int {
	fs := flag.NewFlagSet("tailscale", flag.ContinueOnError)
	https := fs.Int("https", 0, "")
	pos, err := parse(fs, args)
	if err != nil || len(pos) != 1 {
		return o.fail("bad_usage", "usage: gjetr-relay tailscale status|setup|remove [--https N]")
	}
	if *https != 0 {
		if err := config.ValidPort(*https); err != nil {
			return o.fail("bad_usage", "--https: "+err.Error())
		}
	}
	dir, cfg, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	t := o.ts(cfg, *https, listenPort(dir, cfg))
	ctx := context.Background()
	var st tailscale.Status
	var code, msg string
	switch pos[0] {
	case "status":
		st = t.Status(ctx)
	case "setup":
		st, code, msg = t.Setup(ctx)
	case "remove":
		st, code, msg = t.Remove(ctx)
	default:
		return o.fail("bad_usage", "usage: gjetr-relay tailscale status|setup|remove [--https N]")
	}
	if code != "" {
		if !o.json {
			printChecks(o.env.Stderr, st.Checks)
		}
		return o.fail(code, msg)
	}
	return o.emit(st, func(w io.Writer) {
		printChecks(w, st.Checks)
		if st.URL != nil {
			fmt.Fprintf(w, "Published at %s\n", *st.URL)
		} else {
			fmt.Fprintln(w, "Not published.")
		}
	})
}

func printChecks(w io.Writer, checks []tailscale.Check) {
	for _, c := range checks {
		mark := "ok  "
		if !c.OK {
			mark = "FAIL"
		}
		fmt.Fprintf(w, "%s %-9s %s\n", mark, c.ID, c.Message)
		if !c.OK && c.Fix != nil {
			fmt.Fprintf(w, "     fix: %s\n", *c.Fix)
		}
		if !c.OK && c.FixURL != nil {
			fmt.Fprintf(w, "     see: %s\n", *c.FixURL)
		}
	}
}

// ---- doctor

type doctorCheck struct {
	ID      string  `json:"id"`
	OK      bool    `json:"ok"`
	Message string  `json:"message"`
	Fix     *string `json:"fix"`
}

func doctor(o out) int {
	dir, cfg, rc := loadConfig(o)
	if rc != 0 {
		return rc
	}
	var checks []doctorCheck
	add := func(id string, ok bool, msg string, fix string) {
		c := doctorCheck{ID: id, OK: ok, Message: msg}
		if !ok && fix != "" {
			c.Fix = strp(fix)
		}
		checks = append(checks, c)
	}
	st, err := o.gather(dir, cfg)
	if err != nil {
		add("status", false, err.Error(), "")
	}
	add("daemon", st.Running, map[bool]string{true: "the daemon is running", false: "the daemon is not running"}[st.Running], "gjetr-relay service install")
	if st.stale() {
		add("daemon_version", false, "the daemon runs "+*st.DaemonVersion+", this binary is "+st.Version+": it restarts on the new one with service install", "gjetr-relay service install")
	}
	if st.HC.Found && st.HC.Version != nil {
		add("hc", true, "hc "+*st.HC.Version+" at "+st.HC.Path, "")
	} else {
		msg := "hc not found"
		if st.HC.Error != nil {
			msg = *st.HC.Error
		}
		add("hc", false, msg, "install herdr-core (Gjetr's Get started shows how), or set hc_path in "+filepath.Join(dir, config.FileName))
	}
	if keys.Insecure(dir) {
		add("key", false, "relay.key is readable by others", keys.FixCommand(dir))
	} else {
		add("key", true, "relay.key is private (or not made yet)", "")
	}
	lingerOff := false
	if serviceOS(o.env.GOOS) {
		sv := o.svc(dir).Status(context.Background())
		add("service", sv.Installed && sv.Enabled && sv.Running, fmt.Sprintf("%s service: installed %v, enabled %v, running %v", sv.Manager, sv.Installed, sv.Enabled, sv.Running), "gjetr-relay service install")
		if sv.Linger != nil {
			lingerOff = !*sv.Linger
			add("linger", *sv.Linger, map[bool]string{true: "linger is on: the relay runs without a login", false: "linger is off: the relay stops at logout and does not start at boot (a warning, not a blocker)"}[*sv.Linger], "sudo loginctl enable-linger "+o.env.User)
		}
	}
	for _, c := range st.Tailscale.Checks {
		fix := ""
		if c.Fix != nil {
			fix = *c.Fix
		}
		if c.FixURL != nil {
			fix = strings.TrimSpace(fix + " " + *c.FixURL)
		}
		add("tailscale_"+c.ID, c.OK, c.Message, fix)
	}
	if st.Tailscale.FirstFailure() == nil {
		msg := "not published on the tailnet"
		if st.Tailscale.URL != nil {
			msg = "published at " + *st.Tailscale.URL
		}
		add("published", st.Tailscale.Published, msg, "gjetr-relay tailscale setup")
	}
	ok := true
	for _, c := range checks {
		if !c.OK && !(c.ID == "linger" && lingerOff) {
			ok = false
		}
	}
	return o.emit(doctorOut{OK: ok, Checks: checks}, func(w io.Writer) {
		for _, c := range checks {
			mark := "ok  "
			if !c.OK {
				mark = "FAIL"
			}
			fmt.Fprintf(w, "%s %-20s %s\n", mark, c.ID, c.Message)
			if c.Fix != nil {
				fmt.Fprintf(w, "     fix: %s\n", *c.Fix)
			}
		}
	})
}
