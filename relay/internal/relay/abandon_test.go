package relay

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// A phone that asks for large early answers, stops reading, and then sends a
// first message the relay refuses must not hold the handler: the socket is
// closed before the session's writer is waited for (review of 5281987, P1).
func TestARefusedFirstMessageBehindAStuckWriteEndsTheHandler(t *testing.T) {
	blob := make([]byte, 3<<20/2)
	rand.Read(blob) //nolint:errcheck
	big, _ := json.Marshal(map[string]string{"doc": hex.EncodeToString(blob)})
	core := &fakeCore{result: func(method string, _ json.RawMessage) string { return string(big) }}
	// Eight answers of 3 MB in turn take over a second here and can take
	// several times that on a small CI runner under -race: the core's own
	// timeout, which counts a call's wait for its turn, must not cut the last off.
	e := start(t, hcEcho, withCore(core), func(s *Server) { s.coreTimeout = time.Minute })
	calls := make([]wire.Call, 8)
	for i := range calls {
		calls[i] = wire.Call{ID: raw(`"` + strconv.Itoa(i) + `"`), Method: "doc.get", Params: raw(`{}`)}
	}
	_, c := e.handshake2(e.pair("Pixel"), hello2(1, &wire.Early{Calls: calls}))
	// Nobody reads: let the early answers fill the socket's buffers.
	waitFor(t, 45*time.Second, "the early calls ran", func() bool { return core.calls.Load() >= 8 })
	time.Sleep(300 * time.Millisecond)
	c.WS.Write(context.Background(), websocket.MessageText, []byte("not a transport message")) //nolint:errcheck

	e.cancel()
	select {
	case <-e.done:
		e.stopOnce.Do(func() {}) // stopped here; the cleanup must not wait again
	case <-time.After(15 * time.Second): // a close is bounded at a few seconds; the hang was unbounded
		t.Fatal("Serve did not return: the refused socket's handler is still waiting for its writer")
	}
}
