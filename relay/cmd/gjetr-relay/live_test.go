package main

import (
	"bytes"
	"context"
	"os"
	"testing"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// TestLiveHC talks to a running gjetr-relay in front of the real `hc
// connect`. It runs only when GJETR_RELAY_LIVE_URL, _KEY (the relay's public
// key) and _SECRET (an invite secret from `pair`) are set; CI never sets them.
//
//	GJETR_RELAY_LIVE_URL=ws://127.0.0.1:18767/ GJETR_RELAY_LIVE_KEY=… \
//	GJETR_RELAY_LIVE_SECRET=… go test ./cmd/gjetr-relay -run TestLiveHC -v
func TestLiveHC(t *testing.T) {
	url, k, s := os.Getenv("GJETR_RELAY_LIVE_URL"), os.Getenv("GJETR_RELAY_LIVE_KEY"), os.Getenv("GJETR_RELAY_LIVE_SECRET")
	if url == "" || k == "" || s == "" {
		t.Skip("set GJETR_RELAY_LIVE_URL, _KEY and _SECRET to run against a live relay")
	}
	relayPub, err := wire.DecodeKey(k)
	if err != nil {
		t.Fatal(err)
	}
	secret, err := wire.DecodeKey(s)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	key, _ := client.NewDeviceKey()
	c, err := client.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.Pair(c, relayPub, key, secret, wire.Hello{Device: "live", Client: "gjetr live test"}); err != nil {
		t.Fatal(err)
	}
	c.WS.CloseNow()

	c, err = client.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := client.Open(c, relayPub, key, wire.Hello{Device: "live", Client: "gjetr live test"})
	if err != nil {
		t.Fatal(err)
	}
	// hc's line-mode hello, then rpc.discover, whose reply is tens of KB.
	sess.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1,"framed":false}}` + "\n"))
	sess.Write([]byte(`{"jsonrpc":"2.0","id":2,"method":"rpc.discover"}` + "\n"))
	var got []byte
	for bytes.Count(got, []byte("\n")) < 2 {
		p, err := sess.Read()
		if err != nil {
			t.Fatalf("after %d bytes: %v", len(got), err)
		}
		got = append(got, p...)
	}
	lines := bytes.SplitN(got, []byte("\n"), 3)
	t.Logf("hello reply: %.200s", lines[0])
	t.Logf("rpc.discover reply: %d bytes", len(lines[1]))
	if !bytes.Contains(lines[0], []byte(`"id":1`)) || !bytes.Contains(lines[1], []byte(`"id":2`)) {
		t.Fatal("unexpected replies")
	}
	c.WS.CloseNow()
}
