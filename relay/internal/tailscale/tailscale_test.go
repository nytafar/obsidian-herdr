package tailscale

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

const (
	running = `{"BackendState":"Running","Self":{"DNSName":"oma.tailf63b9a.ts.net."},"CertDomains":["oma.tailf63b9a.ts.net"]}`
	prefs   = `{"OperatorUser":"lasse"}`
	// Ten other ports served, as on oma; 18767 free.
	othersOnly = `{"TCP":{"443":{"HTTPS":true},"8443":{"HTTPS":true}},"Web":{"oma.tailf63b9a.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}},"oma.tailf63b9a.ts.net:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8443"}}}}}`
	ours       = `{"TCP":{"18767":{"HTTPS":true}},"Web":{"oma.tailf63b9a.ts.net:18767":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:18767"}}}}}`
	taken      = `{"TCP":{"18767":{"HTTPS":true}},"Web":{"oma.tailf63b9a.ts.net:18767":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:9999"}}}}}`
)

func fake(serveStatus string) *runner.Fake {
	return &runner.Fake{
		Paths: map[string]string{"tailscale": "/usr/bin/tailscale"},
		Answers: map[string]runner.Result{
			"tailscale status --json":       runner.OK(running),
			"tailscale debug prefs":         runner.OK(prefs),
			"tailscale serve status --json": runner.OK(serveStatus),
		},
	}
}

func ts(f *runner.Fake) *Tailscale {
	return &Tailscale{R: f, GOOS: "linux", UID: 1000, User: "lasse", LocalPort: 18767, HTTPSPort: 18767}
}

func noForbidden(t *testing.T, f *runner.Fake) {
	t.Helper()
	for _, c := range f.Joined() {
		if strings.Contains(c, "reset") || strings.Contains(c, "funnel") || strings.Contains(c, " set ") || strings.HasSuffix(c, " set") {
			t.Fatalf("forbidden command run: %s", c)
		}
	}
}

func TestExactArgv(t *testing.T) {
	x := ts(&runner.Fake{})
	if got := strings.Join(x.SetupArgv(), " "); got != "serve --bg --https=18767 http://127.0.0.1:18767" {
		t.Fatal(got)
	}
	if got := strings.Join(x.RemoveArgv(), " "); got != "serve --https=18767 off" {
		t.Fatal(got)
	}
}

func TestSetupPublishes(t *testing.T) {
	f := fake(othersOnly)
	x := ts(f)
	f.Answers["tailscale serve --bg --https=18767 http://127.0.0.1:18767"] = runner.OK("")
	if _, code, msg := x.Setup(context.Background()); code != "" {
		t.Fatal(code, msg)
	}
	calls := f.Joined()
	if !contains(calls, "tailscale serve --bg --https=18767 http://127.0.0.1:18767") {
		t.Fatalf("calls %v", calls)
	}
	noForbidden(t, f)
}

func TestStatusPublished(t *testing.T) {
	f := fake(ours)
	st := ts(f).Status(context.Background())
	if !st.Published || st.URL == nil || *st.URL != "wss://oma.tailf63b9a.ts.net:18767/" || *st.DNSName != "oma.tailf63b9a.ts.net" {
		t.Fatalf("%+v", st)
	}
	if st.FirstFailure() != nil {
		t.Fatalf("failure %+v", st.FirstFailure())
	}
	b, _ := json.Marshal(st)
	for _, k := range []string{`"installed":true`, `"running":true`, `"https_port":18767`, `"published":true`, `"checks":[{"id":"installed"`, `"fix":null`, `"fix_url":null`} {
		if !strings.Contains(string(b), k) {
			t.Fatalf("%s missing from %s", k, b)
		}
	}
}

func TestSetupWhenAlreadyOursDoesNothing(t *testing.T) {
	f := fake(ours)
	if _, code, _ := ts(f).Setup(context.Background()); code != "" {
		t.Fatal(code)
	}
	for _, c := range f.Joined() {
		if strings.Contains(c, "--bg") {
			t.Fatal("ran serve again")
		}
	}
}

func TestPortTakenStops(t *testing.T) {
	f := fake(taken)
	st, code, _ := ts(f).Setup(context.Background())
	if code != "port_taken" || st.Published {
		t.Fatal(code)
	}
	if fx := st.FirstFailure(); fx.ID != "port" || fx.Fix == nil || *fx.Fix != "gjetr-relay tailscale setup --https 18768" {
		t.Fatalf("%+v", fx)
	}
	for _, c := range f.Joined() {
		if strings.Contains(c, "--bg") || strings.Contains(c, "off") {
			t.Fatal("touched a port that is not ours")
		}
	}
}

func TestRemoveOnlyOurs(t *testing.T) {
	f := fake(taken)
	if _, code, _ := ts(f).Remove(context.Background()); code != "port_taken" {
		t.Fatal(code)
	}
	f2 := fake(ours)
	f2.Answers["tailscale serve --https=18767 off"] = runner.OK("")
	if _, code, msg := ts(f2).Remove(context.Background()); code != "" {
		t.Fatal(code, msg)
	}
	if !contains(f2.Joined(), "tailscale serve --https=18767 off") {
		t.Fatal(f2.Joined())
	}
	f3 := fake(othersOnly)
	if _, code, _ := ts(f3).Remove(context.Background()); code != "" {
		t.Fatal(code)
	}
	for _, c := range f3.Joined() {
		if strings.Contains(c, "off") {
			t.Fatal("removed when not published")
		}
	}
	noForbidden(t, f)
	noForbidden(t, f2)
	noForbidden(t, f3)
}

func TestMissing(t *testing.T) {
	f := &runner.Fake{}
	st, code, _ := ts(f).Setup(context.Background())
	if code != "tailscale_missing" || st.Installed {
		t.Fatal(code)
	}
	c := st.Checks[0]
	if c.FixURL == nil || *c.FixURL != "https://tailscale.com/download" {
		t.Fatalf("%+v", c)
	}
	if len(st.Checks) != 5 {
		t.Fatalf("%d checks", len(st.Checks))
	}
	for _, c := range st.Checks[1:] {
		if c.OK || !strings.HasPrefix(c.Message, "not checked") {
			t.Fatalf("%+v", c)
		}
	}
	if len(f.Calls) != 0 {
		t.Fatal(f.Joined())
	}
}

func TestNotRunning(t *testing.T) {
	f := fake(ours)
	f.Answers["tailscale status --json"] = runner.OK(`{"BackendState":"Stopped"}`)
	_, code, _ := ts(f).Setup(context.Background())
	if code != "tailscale_not_running" {
		t.Fatal(code)
	}
}

func TestHTTPSDisabled(t *testing.T) {
	f := fake(ours)
	f.Answers["tailscale status --json"] = runner.OK(`{"BackendState":"Running","Self":{"DNSName":"oma.x.ts.net."}}`)
	st, code, _ := ts(f).Setup(context.Background())
	if code != "https_disabled" || *st.FirstFailure().FixURL != "https://login.tailscale.com/admin/dns" {
		t.Fatal(code)
	}
}

func TestNotOperator(t *testing.T) {
	f := fake(othersOnly)
	f.Answers["tailscale debug prefs"] = runner.OK(`{"OperatorUser":""}`)
	st, code, _ := ts(f).Setup(context.Background())
	if code != "not_operator" || *st.FirstFailure().Fix != "sudo tailscale set --operator=lasse" {
		t.Fatal(code)
	}
	noForbidden(t, f)
}

func TestServeRefusedAsNotOperator(t *testing.T) {
	f := fake(othersOnly)
	delete(f.Answers, "tailscale debug prefs") // unreadable: checked by serve itself
	f.Answers["tailscale serve --bg --https=18767 http://127.0.0.1:18767"] = runner.Fail("Access denied: serve config denied\nUse 'sudo tailscale serve ...' or 'tailscale set --operator=$USER'")
	_, code, _ := ts(f).Setup(context.Background())
	if code != "not_operator" {
		t.Fatal(code)
	}
}

func TestUnreadableServeStatusIsNotClaimed(t *testing.T) {
	f := fake(ours)
	f.Answers["tailscale serve status --json"] = runner.Fail("boom")
	st := ts(f).Status(context.Background())
	if st.Published {
		t.Fatal("claimed a port it could not read")
	}
	if _, code, _ := ts(f).Remove(context.Background()); code == "" {
		t.Fatal("remove went ahead")
	}
}

func TestEmptyServeStatusIsFree(t *testing.T) {
	f := fake("{}")
	st := ts(f).Status(context.Background())
	if st.Published || st.FirstFailure() != nil {
		t.Fatalf("%+v", st)
	}
}

func TestMacSkipsOperator(t *testing.T) {
	f := fake(ours)
	x := ts(f)
	x.GOOS = "darwin"
	st := x.Status(context.Background())
	if !st.Checks[3].OK || st.Checks[3].Message != "not checked on darwin" {
		t.Fatalf("%+v", st.Checks[3])
	}
	for _, c := range f.Joined() {
		if strings.Contains(c, "debug") {
			t.Fatal("read prefs on mac")
		}
	}
}

// The configured port serves something else and the suggested fix,
// `tailscale setup --https 18768`, published on the next one: later checks
// without --https find that publication instead of stopping again.
func TestAnotherPortServingOurTargetIsThePublication(t *testing.T) {
	const elsewhere = `{"TCP":{"18767":{"HTTPS":true},"18768":{"HTTPS":true}},"Web":{"oma.tailf63b9a.ts.net:18767":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:9999"}}},"oma.tailf63b9a.ts.net:18768":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:18767"}}}}}`
	x := ts(fake(elsewhere))
	x.Discover = true
	st := x.Status(context.Background())
	if !st.Published || st.HTTPSPort != 18768 || st.URL == nil || *st.URL != "wss://oma.tailf63b9a.ts.net:18768/" || st.FirstFailure() != nil {
		t.Fatalf("%+v", st)
	}
	f := fake(elsewhere)
	f.Answers["tailscale serve --https=18768 off"] = runner.OK("")
	x = ts(f)
	x.Discover = true
	if _, code, msg := x.Remove(context.Background()); code != "" {
		t.Fatal(code, msg)
	}
	if !contains(f.Joined(), "tailscale serve --https=18768 off") {
		t.Fatalf("calls %v", f.Joined())
	}
	// An explicit --https checks only that port.
	if st := ts(fake(elsewhere)).Status(context.Background()); st.Published || st.FirstFailure() == nil || st.FirstFailure().Code != "port_taken" {
		t.Fatalf("%+v", st)
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Windows: the CLI from Tailscale's installer folder when PATH (read before
// the install) lacks it; no operator to check; a refused serve says why
// without a sudo fix.
func TestWindowsFindsTheInstallerFolderAndHasNoOperator(t *testing.T) {
	t.Setenv("ProgramFiles", `C:\PF`)
	f := &runner.Fake{
		Paths: map[string]string{`C:\PF\Tailscale\tailscale.exe`: `C:\PF\Tailscale\tailscale.exe`},
		Answers: map[string]runner.Result{
			"tailscale.exe status --json":                                   runner.OK(running),
			"tailscale.exe serve status --json":                             runner.OK("{}"),
			"tailscale.exe serve --bg --https=18767 http://127.0.0.1:18767": runner.Fail("Access denied: serve config denied"),
		},
	}
	x := ts(f)
	x.GOOS = "windows"
	x.User = `PAKKE\marti`
	st := x.Status(context.Background())
	if !st.Installed || st.Checks[0].Message != `tailscale at C:\PF\Tailscale\tailscale.exe` {
		t.Fatalf("%+v", st.Checks[0])
	}
	if !st.Checks[3].OK || st.Checks[3].Message != "not checked on windows" {
		t.Fatalf("%+v", st.Checks[3])
	}
	_, code, msg := x.Setup(context.Background())
	if code != "not_operator" || strings.Contains(msg, "sudo") {
		t.Fatal(code, msg)
	}
	for _, c := range f.Joined() {
		if strings.Contains(c, "debug") {
			t.Fatal("read prefs on windows")
		}
	}
	noForbidden(t, f)
}
