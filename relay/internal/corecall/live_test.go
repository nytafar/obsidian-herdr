package corecall

import (
	"encoding/json"
	"os"
	"os/exec"
	"testing"
	"time"
)

// TestLiveHC runs the three reads against a real hc, when GJETR_LIVE_HC
// names its binary:
//
//	GJETR_LIVE_HC=~/.local/bin/hc go test ./internal/corecall -run TestLiveHC -v
//
// It starts nothing in the core and changes nothing there.
func TestLiveHC(t *testing.T) {
	hc := os.Getenv("GJETR_LIVE_HC")
	if hc == "" {
		t.Skip("GJETR_LIVE_HC is not set")
	}
	starts := 0
	c := &Caller{Start: func() (*Proc, error) {
		starts++
		cmd := exec.Command(hc, "connect")
		in, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		return &Proc{In: in, Out: out, Stop: func() {
			in.Close()
			cmd.Process.Kill() //nolint:errcheck
			cmd.Wait()         //nolint:errcheck
		}}, nil
	}}
	defer c.Close()

	began := time.Now()
	res, cerr := c.Call("terminal.list", json.RawMessage(`{"all":true}`))
	if cerr != nil {
		t.Fatalf("terminal.list: %+v", cerr)
	}
	first := time.Since(began)
	var list struct {
		Terminals []json.RawMessage `json:"terminals"`
	}
	if err := json.Unmarshal(res, &list); err != nil {
		t.Fatalf("terminal.list result: %v", err)
	}
	t.Logf("terminal.list {all:true}: %d terminals, %d bytes, %v with the spawn", len(list.Terminals), len(res), first)

	began = time.Now()
	if res, cerr = c.Call("terminal.list", json.RawMessage(`{"all":true}`)); cerr != nil {
		t.Fatalf("second terminal.list: %+v", cerr)
	}
	t.Logf("again on the kept connection: %d bytes, %v", len(res), time.Since(began))

	if res, cerr = c.Call("server.status", nil); cerr != nil {
		t.Fatalf("server.status: %+v", cerr)
	}
	t.Logf("server.status: %s", res)

	// An error of the core's comes back as the core's, and the connection
	// stays good for the next call.
	_, cerr = c.Call("doc.get", json.RawMessage(`{"name":"no-such-doc-oh-test"}`))
	t.Logf("doc.get of a doc that is not there: %+v", cerr)
	if _, cerr = c.Call("server.status", nil); cerr != nil {
		t.Fatalf("server.status after an error: %+v", cerr)
	}
	if starts != 1 {
		t.Fatalf("%d hc connect processes for five calls, want 1", starts)
	}
}
