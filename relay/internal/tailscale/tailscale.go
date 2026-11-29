// Package tailscale publishes the loopback listener on the tailnet with
// `tailscale serve` (spec section 2), and reports whether it is.
//
// It only ever runs these tailscale commands:
//
//	tailscale status --json
//	tailscale debug prefs                (Linux, to read the operator)
//	tailscale serve status --json
//	tailscale serve --bg --https=<port> http://127.0.0.1:<port>
//	tailscale serve --https=<port> off   (only when the port is ours)
//
// Never `tailscale serve reset` (it removes every other service on the
// host), never `tailscale funnel`, never `tailscale set`: the operator fix is
// shown to the user, not run.
package tailscale

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

// Check is one step of the route, in the order the spec gives.
type Check struct {
	ID      string  `json:"id"`
	OK      bool    `json:"ok"`
	Message string  `json:"message"`
	Fix     *string `json:"fix"`
	FixURL  *string `json:"fix_url"`
	// Code is the CLI error code when this check stops setup.
	Code string `json:"-"`
}

// Status is `tailscale status|setup|remove --json`.
type Status struct {
	Installed bool    `json:"installed"`
	Running   bool    `json:"running"`
	DNSName   *string `json:"dns_name"`
	HTTPSPort int     `json:"https_port"`
	Published bool    `json:"published"`
	URL       *string `json:"url"`
	Checks    []Check `json:"checks"`

	portTaken bool
	bin       string
}

// FirstFailure returns the first failed check, or nil.
func (s *Status) FirstFailure() *Check {
	for i := range s.Checks {
		if !s.Checks[i].OK {
			return &s.Checks[i]
		}
	}
	return nil
}

// Tailscale holds what the checks need. Runner is replaced in tests.
type Tailscale struct {
	R         runner.Runner
	GOOS      string
	UID       int
	User      string
	LocalPort int
	HTTPSPort int
}

func str(s string) *string { return &s }

// Target is what serve proxies to: the loopback listener.
func (t *Tailscale) Target() string { return "http://127.0.0.1:" + strconv.Itoa(t.LocalPort) }

// SetupArgv is the exact publish command.
func (t *Tailscale) SetupArgv() []string {
	return []string{"serve", "--bg", "--https=" + strconv.Itoa(t.HTTPSPort), t.Target()}
}

// RemoveArgv is the exact unpublish command.
func (t *Tailscale) RemoveArgv() []string {
	return []string{"serve", "--https=" + strconv.Itoa(t.HTTPSPort), "off"}
}

func (t *Tailscale) find() (string, bool) {
	if p, err := t.R.LookPath("tailscale"); err == nil {
		return p, true
	}
	if t.GOOS == "darwin" {
		const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
		if p, err := t.R.LookPath(app); err == nil {
			return p, true
		}
	}
	return "", false
}

type tsStatus struct {
	BackendState string
	Self         *struct{ DNSName string }
	CertDomains  []string
}

type serveConfig struct {
	TCP map[string]struct {
		HTTPS        bool
		HTTP         bool
		TCPForward   string
		TerminateTLS string
	}
	Web map[string]struct {
		Handlers map[string]struct {
			Proxy string
			Path  string
			Text  string
		}
	}
}

// Status runs the checks. Each failed check leaves the later ones unrun.
func (t *Tailscale) Status(ctx context.Context) Status {
	st := Status{HTTPSPort: t.HTTPSPort, Checks: []Check{}}
	stopped := false
	add := func(c Check) {
		if stopped {
			c = Check{ID: c.ID, Message: "not checked: an earlier check failed"}
		}
		st.Checks = append(st.Checks, c)
		if !c.OK {
			stopped = true
		}
	}

	bin, ok := t.find()
	st.bin = bin
	st.Installed = ok
	if !ok {
		add(Check{ID: "installed", Message: "tailscale is not installed", Fix: str("Install Tailscale and log in"), FixURL: str("https://tailscale.com/download"), Code: "tailscale_missing"})
	} else {
		add(Check{ID: "installed", OK: true, Message: "tailscale at " + bin})
	}

	var ts tsStatus
	if !stopped {
		res := t.R.Run(ctx, bin, "status", "--json")
		if err := json.Unmarshal(res.Stdout, &ts); err != nil && res.Err == nil {
			res.Err = err
		}
		st.Running = ts.BackendState == "Running"
		if ts.Self != nil && ts.Self.DNSName != "" {
			st.DNSName = str(strings.TrimSuffix(ts.Self.DNSName, "."))
		}
		if st.Running {
			add(Check{ID: "running", OK: true, Message: "tailscale is running"})
		} else {
			msg := "tailscale is not running"
			if ts.BackendState != "" {
				msg += " (state " + ts.BackendState + ")"
			} else if res.Err != nil {
				msg += ": " + firstLine(res.Output())
			}
			add(Check{ID: "running", Message: msg, Fix: str("tailscale up"), FixURL: str("https://tailscale.com/download"), Code: "tailscale_not_running"})
		}
	} else {
		add(Check{ID: "running"})
	}

	if !stopped && len(ts.CertDomains) == 0 {
		add(Check{ID: "https", Message: "HTTPS certificates are not enabled on this tailnet", Fix: str("A tailnet admin enables HTTPS in the admin console (DNS, HTTPS Certificates), once per tailnet"), FixURL: str("https://login.tailscale.com/admin/dns"), Code: "https_disabled"})
	} else {
		add(Check{ID: "https", OK: true, Message: "HTTPS certificates are enabled"})
	}

	if stopped {
		add(Check{ID: "operator"})
	} else {
		add(t.operator(ctx, bin))
	}

	if stopped {
		add(Check{ID: "port"})
		return st
	}
	st.Published, st.portTaken = t.portState(ctx, bin)
	switch {
	case st.Published:
		add(Check{ID: "port", OK: true, Message: fmt.Sprintf("https port %d serves %s", t.HTTPSPort, t.Target())})
	case st.portTaken:
		add(Check{ID: "port", Message: fmt.Sprintf("https port %d already serves something else", t.HTTPSPort), Fix: str(fmt.Sprintf("gjetr-relay tailscale setup --https %d", t.HTTPSPort+1)), Code: "port_taken"})
	default:
		add(Check{ID: "port", OK: true, Message: fmt.Sprintf("https port %d is free", t.HTTPSPort)})
	}
	if st.Published && st.DNSName != nil {
		st.URL = str(fmt.Sprintf("wss://%s:%d/", *st.DNSName, t.HTTPSPort))
	}
	return st
}

// operator checks, on Linux, that this user may run `tailscale serve`.
func (t *Tailscale) operator(ctx context.Context, bin string) Check {
	c := Check{ID: "operator", OK: true}
	switch {
	case t.GOOS != "linux":
		c.Message = "not checked on " + t.GOOS
		return c
	case t.UID == 0:
		c.Message = "running as root"
		return c
	case bin == "":
		c.Message = "not checked"
		return c
	}
	res := t.R.Run(ctx, bin, "debug", "prefs")
	var prefs struct{ OperatorUser string }
	if res.Err != nil || json.Unmarshal(res.Stdout, &prefs) != nil {
		c.Message = "could not read the operator; setup reports it if serve is refused"
		return c
	}
	if prefs.OperatorUser == t.User {
		c.Message = t.User + " is the tailscale operator"
		return c
	}
	return t.notOperator()
}

func (t *Tailscale) notOperator() Check {
	return Check{ID: "operator", Message: t.User + " is not the tailscale operator, so tailscale serve is refused", Fix: str("sudo tailscale set --operator=" + t.User), Code: "not_operator"}
}

// portState reads `tailscale serve status --json`: published is true when
// the HTTPS port proxies / to our target; taken when it serves anything else.
func (t *Tailscale) portState(ctx context.Context, bin string) (published, taken bool) {
	res := t.R.Run(ctx, bin, "serve", "status", "--json")
	var sc serveConfig
	if res.Err != nil || (len(strings.TrimSpace(string(res.Stdout))) > 0 && json.Unmarshal(res.Stdout, &sc) != nil) {
		return false, true // unknown: never claim a port we cannot read
	}
	port := strconv.Itoa(t.HTTPSPort)
	tcp, used := sc.TCP[port]
	if !used {
		return false, false
	}
	if !tcp.HTTPS {
		return false, true
	}
	ours := false
	for hostPort, web := range sc.Web {
		if !strings.HasSuffix(hostPort, ":"+port) {
			continue
		}
		for path, h := range web.Handlers {
			if path != "/" || strings.TrimSuffix(h.Proxy, "/") != t.Target() {
				return false, true
			}
			ours = true
		}
	}
	return ours, !ours
}

// Setup publishes the listener. It returns the status and, when a check or
// serve fails, the error code and message.
func (t *Tailscale) Setup(ctx context.Context) (Status, string, string) {
	st := t.Status(ctx)
	if f := st.FirstFailure(); f != nil {
		return st, f.Code, f.Message
	}
	if st.Published {
		return st, "", ""
	}
	res := t.R.Run(ctx, st.bin, t.SetupArgv()...)
	if res.Err != nil {
		out := res.Output()
		if strings.Contains(strings.ToLower(out), "access denied") || strings.Contains(out, "--operator") {
			c := t.notOperator()
			return t.Status(ctx), c.Code, c.Message
		}
		return t.Status(ctx), "serve_failed", "tailscale serve failed: " + firstLine(out)
	}
	return t.Status(ctx), "", ""
}

// Remove unpublishes the listener, only if the port serves our target.
func (t *Tailscale) Remove(ctx context.Context) (Status, string, string) {
	st := t.Status(ctx)
	if !st.Installed {
		return st, "tailscale_missing", "tailscale is not installed"
	}
	if st.portTaken {
		return st, "port_taken", fmt.Sprintf("https port %d serves something else; left alone", t.HTTPSPort)
	}
	if !st.Published {
		return st, "", ""
	}
	res := t.R.Run(ctx, st.bin, t.RemoveArgv()...)
	if res.Err != nil {
		return t.Status(ctx), "serve_failed", "tailscale serve off failed: " + firstLine(res.Output())
	}
	return t.Status(ctx), "", ""
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
