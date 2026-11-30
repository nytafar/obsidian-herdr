//go:build windows

package relay

import (
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
)

// A child hc starts to outlive it (its core, with CREATE_BREAKAWAY_FROM_JOB)
// leaves the session's job and survives the session; hc itself does not.
func TestABreakawayChildOutlivesTheSession(t *testing.T) {
	e := start(t, fakehc.Breakaway)
	s := e.live(e.pair("Pixel"))
	pids := e.waitPIDs(2)
	hc, child := pids[0], pids[1]
	if child == -1 {
		t.Skip("this process's own job refuses breaking away")
	}
	go s.Conn.(*wsconnConn).WS.Close(websocket.StatusNormalClosure, "")
	e.waitGone(hc, 2*time.Second)
	waitNoSessions(t, e, 2*time.Second)
	time.Sleep(300 * time.Millisecond)
	if !alive(child) {
		t.Fatal("the child that broke away was ended with the session")
	}
	fakehc.Kill(child)
}
