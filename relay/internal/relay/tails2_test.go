package relay

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/client"
	"github.com/nytafar/obsidian-herdr/relay/internal/fakehc"
	"github.com/nytafar/obsidian-herdr/relay/internal/tails"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// Protocol 2: the relay's own core calls, the early block, compression,
// and tails and files (through an in-memory reader, then the real one).

const transcript = "/t/a.jsonl"

// --- calls ---

func TestCallsAreAnsweredByTheRelaysOwnCoreConnection(t *testing.T) {
	var mu sync.Mutex
	var params []string
	core := &fakeCore{}
	core.result = func(method string, p json.RawMessage) string {
		mu.Lock()
		params = append(params, string(p))
		mu.Unlock()
		return `{"method":"` + method + `"}`
	}
	e := start(t, hcEcho, withCore(core))
	p := e.live2(e.pair("Pixel"))
	p.ctl(h(wire.TCall, "id", 7, "method", "terminal.list", "params", map[string]any{"all": true}))
	if m := p.got(wire.TCallResult, byID("7")); string(m.Body) != `{"method":"terminal.list"}` {
		t.Fatalf("result %q", m.Body)
	}
	p.ctl(h(wire.TCall, "id", "s", "method", "server.status"))
	p.got(wire.TCallResult, byID(`"s"`))
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(params, []string{`{"all":true}`, `{}`}) {
		t.Fatalf("the core was called with %q", params)
	}
	// Only the three reads; anything else is the phone's own pipe's business.
	for _, method := range []string{"terminal.kill", "agent.start", "events.subscribe", ""} {
		p.ctl(h(wire.TCall, "id", "k", "method", method))
		if m := p.got(wire.TCallError, byID(`"k"`)); m.Header.Kind != wire.KindNotEarly {
			t.Fatalf("%q: kind %q, want not_early", method, m.Header.Kind)
		}
	}
	p.ctl(h(wire.TCall, "id", 8, "method", "doc.get", "params", []int{1}))
	if m := p.got(wire.TCallError, byID("8")); m.Header.Kind != wire.KindBadParams {
		t.Fatalf("kind %q, want bad_params", m.Header.Kind)
	}
	if core.calls.Load() != 2 || core.starts.Load() != 1 {
		t.Fatalf("%d calls on %d core connections, want 2 on 1", core.calls.Load(), core.starts.Load())
	}
	if n := len(e.hcPIDs()); n != 0 {
		t.Fatalf("%d hc started for calls", n)
	}
}

func TestTheRelaysCoreConnectionIsOnePlainHCConnect(t *testing.T) {
	e := start(t, fakehc.Plain)
	p := e.live2(e.pair("Pixel"))
	for _, id := range []string{"1", "2", "3"} {
		p.ctl(h(wire.TCall, "id", json.RawMessage(id), "method", "doc.get", "params", map[string]any{"path": "a"}))
		if m := p.got(wire.TCallResult, byID(id)); string(m.Body) != `{"method":"doc.get"}` {
			t.Fatalf("result %q", m.Body)
		}
	}
	pids := e.waitPIDs(1)
	if len(e.hcPIDs()) != 1 {
		t.Fatalf("hc processes %v for three calls, want one", e.hcPIDs())
	}
	e.stop()
	if alive(pids[0]) {
		t.Fatal("the relay's core connection outlived it")
	}
}

func TestASeventeenthRequestAtOnceIsRefused(t *testing.T) {
	hold := make(chan struct{})
	core := &fakeCore{result: func(string, json.RawMessage) string { <-hold; return `{}` }}
	e := start(t, hcEcho, withCore(core))
	p := e.live2(e.pair("Pixel"))
	for id := 1; id <= 17; id++ {
		p.ctl(h(wire.TCall, "id", id, "method", "server.status"))
	}
	if m := p.got(wire.TCallError, byID("17")); m.Header.Kind != wire.KindLimit {
		t.Fatalf("kind %q, want limit", m.Header.Kind)
	}
	p.alive2()
	close(hold)
	for id := 1; id <= 16; id++ {
		p.got(wire.TCallResult, byID(strconv.Itoa(id)))
	}
	// And there is room again.
	p.ctl(h(wire.TCall, "id", 18, "method", "server.status"))
	p.got(wire.TCallResult, byID("18"))
}

// --- the early block ---

func TestEarlyAnswersComeBeforeThePhoneSaysAnything(t *testing.T) {
	core := &fakeCore{}
	tl := newFakeTails()
	tl.add(transcript, "first\nsecond\n")
	e := start(t, hcEcho, withCore(core), withTails(tl))
	early := &wire.Early{
		Calls: []wire.Call{
			{ID: raw(`"a"`), Method: "terminal.list", Params: raw(`{"all":true}`)},
			{ID: raw(`"b"`), Method: "terminal.kill"},
		},
		Tails: []wire.TailOpen{{ID: raw(`1`), Path: transcript}, {ID: raw(`2`), Path: "/etc/passwd"}},
		Pipes: 2, // a hint from the first draft of the spec: ignored
	}
	p := e.open2(e.pair("Pixel"), hello2(1, early))
	if p.s.Reply.Early != wire.EarlyOK {
		t.Fatalf("early %q", p.s.Reply.Early)
	}
	if m := p.got(wire.TCallResult, byID(`"a"`)); string(m.Body) != `{"method":"terminal.list"}` {
		t.Fatalf("result %q", m.Body)
	}
	if m := p.got(wire.TCallError, byID(`"b"`)); m.Header.Kind != wire.KindNotEarly {
		t.Fatalf("kind %q, want not_early", m.Header.Kind)
	}
	m := p.got(wire.TTailData, byID("1"))
	if string(m.Body) != "first\nsecond\n" || !m.Header.Restart || !m.Header.EOF {
		t.Fatalf("tail.data %s %q", m.RawHeader, m.Body)
	}
	if m := p.got(wire.TTailError, byID("2")); m.Header.Kind != wire.KindForbidden {
		t.Fatalf("kind %q, want forbidden", m.Header.Kind)
	}
	// All of that with the socket not yet a session, and no hc.
	if n := sessions(e); n != 0 {
		t.Fatalf("%d sessions before the phone's first message", n)
	}
	if n := len(e.hcPIDs()); n != 0 {
		t.Fatalf("%d hc started by an early block", n)
	}
	// The early tail goes on into the session.
	p.ping()
	tl.add(transcript, "third\n")
	if m := p.got(wire.TTailData, byID("1")); string(m.Body) != "third\n" || m.Header.Start != 13 || m.Header.Restart {
		t.Fatalf("tail.data %s %q", m.RawHeader, m.Body)
	}
}

func TestEarlyTailsAreCappedAndShareABudget(t *testing.T) {
	core := &fakeCore{}
	tl := newFakeTails()
	early := &wire.Early{}
	for i := 1; i <= 4; i++ {
		path := "/t/" + strconv.Itoa(i) + ".jsonl"
		tl.add(path, "line\n")
		early.Tails = append(early.Tails, wire.TailOpen{ID: raw(strconv.Itoa(i)), Path: path})
	}
	for i := 1; i <= 9; i++ {
		early.Calls = append(early.Calls, wire.Call{ID: raw(strconv.Itoa(i)), Method: "server.status"})
	}
	e := start(t, hcEcho, withCore(core), withTails(tl))
	p := e.open2(e.pair("Pixel"), hello2(1, early))
	for _, id := range []string{"1", "2", "3"} {
		p.got(wire.TTailData, byID(id))
	}
	if m := p.got(wire.TTailError, byID("4")); m.Header.Kind != wire.KindLimit {
		t.Fatalf("fourth early tail: kind %q, want limit", m.Header.Kind)
	}
	// Three default windows are 768 KiB; the budget is 512 KiB, split evenly.
	opened := tl.opened()
	if len(opened) != 3 {
		t.Fatalf("%d tails opened", len(opened))
	}
	for _, o := range opened {
		if o.Window != 512*1024/3 {
			t.Fatalf("window %d, want %d", o.Window, 512*1024/3)
		}
	}
	for i := 1; i <= 8; i++ {
		p.got(wire.TCallResult, byID(strconv.Itoa(i)))
	}
	if m := p.got(wire.TCallError, byID("9")); m.Header.Kind != wire.KindLimit {
		t.Fatalf("ninth early call: kind %q, want limit", m.Header.Kind)
	}

	// Windows the phone asked for are kept when they fit the budget.
	early = &wire.Early{Tails: []wire.TailOpen{{ID: raw(`1`), Path: "/t/1.jsonl", Window: 4096}, {ID: raw(`2`), Path: "/t/2.jsonl"}}}
	q := e.open2(e.pair("Tablet"), hello2(1, early))
	q.got(wire.TTailData, byID("1"))
	q.got(wire.TTailData, byID("2"))
	var windows []int64
	for _, o := range tl.opened()[3:] {
		windows = append(windows, o.Window)
	}
	slices.Sort(windows)
	if !slices.Equal(windows, []int64{4096, 256 * 1024}) {
		t.Fatalf("windows %v", windows)
	}
}

func TestEarlyTurnedOffRunsNothing(t *testing.T) {
	core := &fakeCore{}
	e := start(t, hcEcho, withCore(core), func(s *Server) { s.NoEarly = true })
	early := &wire.Early{Calls: []wire.Call{{ID: raw(`1`), Method: "server.status"}}}
	p := e.open2(e.pair("Pixel"), hello2(1, early))
	if r := p.s.Reply; r.Early != wire.EarlyOff || slices.Contains(r.Caps, wire.CapEarly) {
		t.Fatalf("reply %+v", r)
	}
	p.ping()
	p.none(wire.TCallResult)
	if core.calls.Load() != 0 {
		t.Fatal("an early call ran with early off")
	}
	// The same call on the open socket is answered.
	p.ctl(h(wire.TCall, "id", 2, "method", "server.status"))
	p.got(wire.TCallResult, byID("2"))
}

func TestAnEarlyBlockWhoseSocketNeverSpeaksIsCleanedUp(t *testing.T) {
	tl := newFakeTails()
	tl.add(transcript, "one\n")
	e := start(t, hcEcho, withCore(&fakeCore{}), withTails(tl), func(s *Server) { s.HandshakeTimeout = time.Second })
	d := e.pair("Pixel")
	p := e.open2(d, hello2(1, &wire.Early{Tails: []wire.TailOpen{{ID: raw(`1`), Path: transcript}}}))
	p.got(wire.TTailData, byID("1"))
	if code := p.code(); code != wire.CloseProtocol {
		t.Fatalf("close %d, want 4400", code)
	}
	waitFor(t, time.Second, "the early tail closed", func() bool { return tl.open() == 0 })
	if n := sessions(e); n != 0 {
		t.Fatalf("%d sessions", n)
	}
}

// --- compression ---

func TestBodiesAreDeflatedOnlyWhenBothSidesSaySo(t *testing.T) {
	big := `{"terminals":"` + strings.Repeat("abcdefghij", 12_000) + `"}`
	result := func(method string, _ json.RawMessage) string {
		if method == "terminal.list" {
			return big
		}
		return `{"small":true}`
	}
	list := func(p *phone) client.Message {
		p.ctl(h(wire.TCall, "id", 1, "method", "terminal.list"))
		m := p.got(wire.TCallResult, byID("1"))
		if string(m.Body) != big {
			p.t.Fatalf("a body of %d bytes came back as %d", len(big), len(m.Body))
		}
		return m
	}
	e := start(t, hcEcho, withCore(&fakeCore{result: result}))
	d := e.pair("Pixel")

	p := e.live2(d)
	if m := list(p); !m.Deflated || m.Parts != 1 {
		t.Fatalf("with z.deflate-raw: deflated %v in %d parts, want one deflated message", m.Deflated, m.Parts)
	}
	p.ctl(h(wire.TCall, "id", 2, "method", "server.status"))
	if m := p.got(wire.TCallResult, byID("2")); m.Deflated {
		t.Fatal("a body of 14 bytes was deflated")
	}

	// A phone that does not name the capability gets plain parts.
	plain := wire.Hello2{Device: "x", Caps: []string{wire.CapPipes, wire.CapCall}}
	q := e.open2(d, plain)
	if m := list(q); m.Deflated || m.Parts != 2 {
		t.Fatalf("without the capability: deflated %v in %d parts, want two plain parts", m.Deflated, m.Parts)
	}

	// And so does every phone when the relay's config turns it off.
	e2 := start(t, hcEcho, withCore(&fakeCore{result: result}), func(s *Server) { s.NoCompression = true })
	r := e2.live2(e2.pair("Pixel"))
	if slices.Contains(r.s.Reply.Caps, wire.CapDeflate) {
		t.Fatalf("caps %v with compression off", r.s.Reply.Caps)
	}
	if m := list(r); m.Deflated || m.Parts != 2 {
		t.Fatalf("compression off: deflated %v in %d parts", m.Deflated, m.Parts)
	}
}

// --- tails ---

func tailsEnv(t *testing.T, opts ...option) (*env, *fakeTails, *phone) {
	t.Helper()
	tl := newFakeTails()
	t.Cleanup(tl.free)
	tl.add(transcript, "alpha\nbeta\n")
	e := start(t, hcEcho, append([]option{withTails(tl)}, opts...)...)
	return e, tl, e.live2(e.pair("Pixel"))
}

func TestATailSendsTheWindowThenWhatIsAppended(t *testing.T) {
	_, tl, p := tailsEnv(t)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", transcript))
	m := p.got(wire.TTailData, byID("1"))
	hd := m.Header
	if string(m.Body) != "alpha\nbeta\n" || !hd.Restart || hd.Start != 0 || hd.End != 11 || !hd.EOF || hd.Epoch == nil || *hd.Epoch == "" {
		t.Fatalf("first tail.data %s %q", m.RawHeader, m.Body)
	}
	// start, end, line and eof are always written, zero or not.
	for _, field := range []string{`"start":0`, `"end":11`, `"line":0`, `"eof":true`, `"epoch":"`} {
		if !bytes.Contains(m.RawHeader, []byte(field)) {
			t.Fatalf("header %s lacks %s", m.RawHeader, field)
		}
	}
	epoch := *hd.Epoch
	tl.add(transcript, "gamma\n")
	m = p.got(wire.TTailData, byID("1"))
	if string(m.Body) != "gamma\n" || m.Header.Restart || m.Header.Start != 11 || m.Header.End != 17 || m.Header.Line != 2 || !m.Header.EOF {
		t.Fatalf("pushed tail.data %s %q", m.RawHeader, m.Body)
	}
	// An unterminated line is not a line yet.
	tl.add(transcript, "del")
	tl.add(transcript, "ta\n")
	if m = p.got(wire.TTailData, byID("1")); string(m.Body) != "delta\n" {
		t.Fatalf("got %q", m.Body)
	}

	// A cursor that fits is continued, with no restart.
	p.ctl(h(wire.TTailOpen, "id", 2, "path", transcript, "epoch", epoch, "offset", 11))
	m = p.got(wire.TTailData, byID("2"))
	if string(m.Body) != "gamma\ndelta\n" || m.Header.Restart || m.Header.Start != 11 {
		t.Fatalf("continued tail.data %s %q", m.RawHeader, m.Body)
	}
	// One at the end is answered with nothing new: every tail.open is answered.
	p.ctl(h(wire.TTailOpen, "id", 3, "path", transcript, "epoch", epoch, "offset", 23))
	m = p.got(wire.TTailData, byID("3"))
	if len(m.Body) != 0 || m.Header.Restart || m.Header.Start != 23 || m.Header.End != 23 || !m.Header.EOF {
		t.Fatalf("up-to-date tail.data %s %q", m.RawHeader, m.Body)
	}
	// Another file's cursor starts over, with the window the phone asked for.
	p.ctl(h(wire.TTailOpen, "id", 4, "path", transcript, "epoch", "another", "offset", 6, "window", 6, "partial", true))
	m = p.got(wire.TTailData, byID("4"))
	if string(m.Body) != "delta\n" || !m.Header.Restart || m.Header.Start != 17 {
		t.Fatalf("restarted tail.data %s %q", m.RawHeader, m.Body)
	}
	last := tl.opened()[3]
	if !last.HasCursor || last.Epoch != "another" || last.Offset != 6 || last.Window != 6 || !last.Partial {
		t.Fatalf("the reader was asked for %+v", last)
	}
	if first := tl.opened()[0]; first.HasCursor || first.Window != 0 {
		t.Fatalf("the reader was asked for %+v", first)
	}
}

func TestALongWindowComesInChunksOfTheLimit(t *testing.T) {
	_, tl, p := tailsEnv(t)
	line := strings.Repeat("y", 999) + "\n"
	want := strings.Repeat(line, 100)
	tl.add("/t/long.jsonl", want)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", "/t/long.jsonl"))
	var got []byte
	for n := 1; ; n++ {
		m := p.got(wire.TTailData, byID("1"))
		if len(m.Body) > 32*1024 || int(m.Header.End-m.Header.Start) != len(m.Body) || int(m.Header.Start) != len(got) {
			t.Fatalf("chunk %d: %s with %d bytes", n, m.RawHeader, len(m.Body))
		}
		if m.Header.Restart != (n == 1) {
			t.Fatalf("chunk %d: restart %v", n, m.Header.Restart)
		}
		if !m.Deflated {
			t.Fatalf("chunk %d was not deflated", n)
		}
		got = append(got, m.Body...)
		if m.Header.EOF {
			break
		}
	}
	if string(got) != want {
		t.Fatalf("%d bytes arrived, want %d", len(got), len(want))
	}
}

func TestPauseResumeAndClose(t *testing.T) {
	_, tl, p := tailsEnv(t)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", transcript))
	p.got(wire.TTailData, byID("1"))
	p.ctl(h(wire.TTailPause, "id", 1))
	p.ping()
	tl.add(transcript, "while paused\n")
	time.Sleep(150 * time.Millisecond)
	if n := p.count(wire.TTailData); n != 1 {
		t.Fatalf("%d tail.data while paused", n-1)
	}
	p.ctl(h(wire.TTailResume, "id", 1))
	if m := p.got(wire.TTailData, byID("1")); string(m.Body) != "while paused\n" {
		t.Fatalf("after resume %q", m.Body)
	}
	p.ctl(h(wire.TTailClose, "id", 1))
	waitFor(t, time.Second, "the tail closed", func() bool { return tl.open() == 0 })
	tl.add(transcript, "after close\n")
	p.ping()
	time.Sleep(100 * time.Millisecond)
	if n := p.count(wire.TTailData); n != 2 {
		t.Fatal("tail.data after tail.close")
	}
	// Messages for a tail that is not open are ignored.
	p.ctl(h(wire.TTailPause, "id", 1))
	p.ctl(h(wire.TTailClose, "id", 99))
	p.alive2()
	// Opening an id that is open closes the earlier tail.
	p.ctl(h(wire.TTailOpen, "id", 5, "path", transcript))
	p.got(wire.TTailData, byID("5"))
	p.ctl(h(wire.TTailOpen, "id", 5, "path", transcript))
	p.got(wire.TTailData, byID("5"))
	waitFor(t, time.Second, "one tail left", func() bool { return tl.open() == 1 })
}

func TestTailErrorsAndTheLimitOfEight(t *testing.T) {
	_, tl, p := tailsEnv(t)
	for path, kind := range map[string]string{"/etc/passwd": wire.KindForbidden, "/t/none.jsonl": wire.KindNotFound} {
		p.ctl(h(wire.TTailOpen, "id", "x", "path", path))
		if m := p.got(wire.TTailError, byID(`"x"`)); m.Header.Kind != kind {
			t.Fatalf("%s: kind %q, want %s", path, m.Header.Kind, kind)
		}
	}
	for id := 1; id <= 8; id++ {
		p.ctl(h(wire.TTailOpen, "id", id, "path", transcript))
		p.got(wire.TTailData, byID(strconv.Itoa(id)))
	}
	p.ctl(h(wire.TTailOpen, "id", 9, "path", transcript))
	if m := p.got(wire.TTailError, byID("9")); m.Header.Kind != wire.KindLimit {
		t.Fatalf("ninth tail: kind %q, want limit", m.Header.Kind)
	}
	if n := tl.open(); n != 8 {
		t.Fatalf("%d tails open in the reader", n)
	}
	p.ctl(h(wire.TTailClose, "id", 3))
	p.ctl(h(wire.TTailOpen, "id", 9, "path", transcript))
	p.got(wire.TTailData, byID("9"))
}

// A file swapped under a tail for something the reader refuses: the tail
// ends with that error and nothing else of the socket changes.
func TestATailWhoseFileTurnsForbiddenEndsWithThatError(t *testing.T) {
	_, tl, p := tailsEnv(t)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", transcript))
	p.got(wire.TTailData, byID("1"))
	tl.add("/t/b.jsonl", "other\n")
	p.ctl(h(wire.TTailOpen, "id", 2, "path", "/t/b.jsonl"))
	p.got(wire.TTailData, byID("2"))
	tl.deny(transcript)
	m := p.got(wire.TTailError, byID("1"))
	if m.Header.Kind != wire.KindForbidden || m.Header.Message != "" {
		t.Fatalf("tail.error %s", m.RawHeader)
	}
	waitFor(t, time.Second, "the tail closed", func() bool { return tl.open() == 1 })
	tl.add("/t/b.jsonl", "more\n")
	if m := p.got(wire.TTailData, byID("2")); string(m.Body) != "more\n" {
		t.Fatalf("the other tail got %q", m.Body)
	}
	if n := p.count(wire.TTailError); n != 1 {
		t.Fatalf("%d tail.error for one tail", n)
	}
}

// --- paging back, ranges and folders ---

func TestTailBeforePagesBack(t *testing.T) {
	_, _, p := tailsEnv(t)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", transcript))
	p.got(wire.TTailData, byID("1"))
	p.ctl(h(wire.TTailBefore, "id", 1, "rid", "b1", "before", 11, "bytes", 5))
	m := p.got(wire.TTailBeforeData, byID(`"b1"`))
	if string(m.Body) != "beta\n" || m.Header.Start != 6 || m.Header.End != 11 || m.Header.Line != 1 || !m.Header.EOF {
		t.Fatalf("tail.before.data %s %q", m.RawHeader, m.Body)
	}
	p.ctl(h(wire.TTailBefore, "id", 1, "rid", "b2", "before", 3, "bytes", 5))
	if m := p.got(wire.TTailBeforeError, byID(`"b2"`)); m.Header.Kind != wire.KindBadOffset {
		t.Fatalf("kind %q, want bad_offset", m.Header.Kind)
	}
	p.ctl(h(wire.TTailBefore, "id", 99, "rid", "b3", "before", 11, "bytes", 5))
	if m := p.got(wire.TTailBeforeError, byID(`"b3"`)); m.Header.Kind != wire.KindGone {
		t.Fatalf("kind %q, want gone", m.Header.Kind)
	}
}

func TestFileReadAndFileList(t *testing.T) {
	_, _, p := tailsEnv(t)
	p.ctl(h(wire.TFileRead, "rid", 1, "path", transcript, "offset", 2, "len", 6))
	m := p.got(wire.TFileData, byID("1"))
	if string(m.Body) != "pha\nbe" || m.Header.Start != 2 || m.Header.End != 8 || !m.Header.EOF {
		t.Fatalf("file.data %s %q", m.RawHeader, m.Body)
	}
	// Longer than a chunk: pieces of the limit, the last with eof.
	p.ctl(h(wire.TFileRead, "rid", 2, "path", "/t/big", "offset", 0, "len", 200_000))
	total := 0
	for {
		m := p.got(wire.TFileData, byID("2"))
		if len(m.Body) > 32*1024 || int(m.Header.Start) != total {
			t.Fatalf("file.data %s with %d bytes at %d", m.RawHeader, len(m.Body), total)
		}
		total += len(m.Body)
		if m.Header.EOF {
			break
		}
	}
	if total != 200_000 {
		t.Fatalf("%d bytes, want 200000", total)
	}
	for path, kind := range map[string]string{"/etc/passwd": wire.KindForbidden, "/t/none": wire.KindNotFound} {
		p.ctl(h(wire.TFileRead, "rid", "e", "path", path, "len", 10))
		if m := p.got(wire.TFileError, byID(`"e"`)); m.Header.Kind != kind {
			t.Fatalf("%s: kind %q, want %s", path, m.Header.Kind, kind)
		}
	}
	p.ctl(h(wire.TFileRead, "rid", "big", "path", transcript, "len", 64<<20))
	if m := p.got(wire.TFileError, byID(`"big"`)); m.Header.Kind != wire.KindTooLarge {
		t.Fatalf("kind %q, want too_large", m.Header.Kind)
	}

	p.ctl(h(wire.TFileList, "rid", "L", "dir", "/t"))
	m = p.got(wire.TFileListData, byID(`"L"`))
	var entries []DirEntry
	if err := json.Unmarshal(m.Body, &entries); err != nil || len(entries) != 1 || entries[0] != (DirEntry{Name: "a.jsonl", Size: 11}) {
		t.Fatalf("file.list.data %q (%v)", m.Body, err)
	}
	p.ctl(h(wire.TFileList, "rid", "L2", "dir", "/home"))
	if m := p.got(wire.TFileListError, byID(`"L2"`)); m.Header.Kind != wire.KindForbidden {
		t.Fatalf("kind %q, want forbidden", m.Header.Kind)
	}
}

// --- the writer's classes, end to end ---

// A bulk read that never ends shares the socket with keys and a live tail:
// both get through while it flows.
func TestKeysAndLiveTailsAreNotBehindABulkRead(t *testing.T) {
	_, tl, p := tailsEnv(t)
	p.lean.Store(true)
	p.openPipe(1)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", transcript))
	p.got(wire.TTailData, byID("1"))
	p.ctl(h(wire.TFileRead, "rid", 9, "path", "/t/endless", "offset", 0, "len", 1<<20))
	p.got(wire.TFileData, byID("9"))
	for range 20 {
		p.write(1, "key\n")
		if got := p.pipe(1, 4); got != "key\n" {
			t.Fatalf("got %q", got)
		}
	}
	tl.add(transcript, "live\n")
	p.got(wire.TTailData, byID("1"))
	p.ping()
	if n := p.count(wire.TFileData); n < 3 {
		t.Fatalf("only %d file.data arrived meanwhile: the read was not flowing", n)
	}
	close(tl.stop)
	p.got(wire.TFileData, func(m client.Message) bool { return m.Header.EOF })
}

// --- a reader that hangs ---

// One call into the reader that never returns (a folder that is a FIFO, a
// dead network mount) holds its own request and nothing else, and the
// socket ends without waiting for it.
func TestAStuckReaderHoldsNeitherKeysNorPingsNorTheSocketsEnd(t *testing.T) {
	e, tl, p := tailsEnv(t)
	tl.add("/t/stuck", "x\n")
	p.openPipe(1)
	p.ctl(h(wire.TTailOpen, "id", 1, "path", "/t/stuck"))
	p.ctl(h(wire.TFileList, "rid", 2, "dir", "/t/stuck"))
	p.ctl(h(wire.TTailPause, "id", 1))
	p.ctl(h(wire.TTailBefore, "id", 1, "rid", 3, "before", 2, "bytes", 2))
	p.ctl(h(wire.TTailOpen, "id", 4, "path", transcript))
	p.got(wire.TTailData, byID("4"))
	p.ping()
	p.write(1, "key\n")
	if got := p.pipe(1, 4); got != "key\n" {
		t.Fatalf("got %q", got)
	}
	pid := e.waitPIDs(1)[0]
	p.ws.WS.CloseNow() //nolint:errcheck
	waitNoSessions(t, e, time.Second)
	e.waitGone(pid, time.Second)
	// When the reader comes back, what it opened is closed.
	tl.free()
	waitFor(t, time.Second, "every tail closed", func() bool { return tl.open() == 0 })
}

func TestTheSocketsEndClosesItsTails(t *testing.T) {
	e, tl, p := tailsEnv(t)
	for id := 1; id <= 3; id++ {
		p.ctl(h(wire.TTailOpen, "id", id, "path", transcript))
		p.got(wire.TTailData, byID(strconv.Itoa(id)))
	}
	p.ws.WS.CloseNow() //nolint:errcheck
	waitFor(t, time.Second, "every tail closed", func() bool { return tl.open() == 0 })
	waitNoSessions(t, e, time.Second)
}

// --- the real reader behind the same interface ---

func TestTheTranscriptReaderBehindTheSession(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := tails.New(tails.Config{Roots: []string{root}, Poll: 10 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { svc.Close() }) //nolint:errcheck
	file := filepath.Join(root, "project", "s.jsonl")
	if err := os.Mkdir(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("{\"n\":1}\n{\"n\":2}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "o.jsonl")
	os.WriteFile(outside, []byte("{\"secret\":1}\n"), 0o600) //nolint:errcheck

	e := start(t, hcEcho, func(s *Server) { s.Tails = ServeTails(svc) })
	early := &wire.Early{Tails: []wire.TailOpen{{ID: raw(`1`), Path: file}}}
	p := e.open2(e.pair("Pixel"), hello2(1, early))
	if !slices.Contains(p.s.Reply.Caps, wire.CapTail) {
		t.Fatalf("caps %v lack tail", p.s.Reply.Caps)
	}
	m := p.got(wire.TTailData, byID("1"))
	if string(m.Body) != "{\"n\":1}\n{\"n\":2}\n" || !m.Header.Restart || !m.Header.EOF || m.Header.Epoch == nil || len(*m.Header.Epoch) != 22 {
		t.Fatalf("tail.data %s %q", m.RawHeader, m.Body)
	}
	epoch := *m.Header.Epoch
	p.ping()

	f, err := os.OpenFile(file, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.WriteString("{\"n\":3}\n") //nolint:errcheck
	m = p.got(wire.TTailData, byID("1"))
	if string(m.Body) != "{\"n\":3}\n" || m.Header.Start != 16 || m.Header.Line != 2 || m.Header.Restart {
		t.Fatalf("pushed tail.data %s %q", m.RawHeader, m.Body)
	}
	// A reconnect continues from its cursor.
	p.ctl(h(wire.TTailOpen, "id", 2, "path", file, "epoch", epoch, "offset", 16))
	m = p.got(wire.TTailData, byID("2"))
	if string(m.Body) != "{\"n\":3}\n" || m.Header.Restart || m.Header.Start != 16 {
		t.Fatalf("continued tail.data %s %q", m.RawHeader, m.Body)
	}
	p.ctl(h(wire.TTailBefore, "id", 1, "rid", "b", "before", 16, "bytes", 8))
	m = p.got(wire.TTailBeforeData, byID(`"b"`))
	if string(m.Body) != "{\"n\":2}\n" || m.Header.Start != 8 || m.Header.Line != 1 {
		t.Fatalf("tail.before.data %s %q", m.RawHeader, m.Body)
	}
	p.ctl(h(wire.TFileRead, "rid", "r", "path", file, "offset", 1, "len", 5))
	if m = p.got(wire.TFileData, byID(`"r"`)); string(m.Body) != "\"n\":1" || !m.Header.EOF {
		t.Fatalf("file.data %s %q", m.RawHeader, m.Body)
	}
	p.ctl(h(wire.TFileList, "rid", "l", "dir", filepath.Dir(file)))
	m = p.got(wire.TFileListData, byID(`"l"`))
	var entries []DirEntry
	if err := json.Unmarshal(m.Body, &entries); err != nil || len(entries) != 1 || entries[0].Name != "s.jsonl" || entries[0].Size != 24 {
		t.Fatalf("file.list.data %q (%v)", m.Body, err)
	}

	// The path check is the reader's, and its refusals reach the phone.
	for path, kind := range map[string]string{
		outside:                               wire.KindForbidden,
		"/etc/passwd":                         wire.KindForbidden,
		root + "/../o.jsonl":                  wire.KindForbidden,
		filepath.Join(root, "missing.jsonl"):  wire.KindNotFound,
		filepath.Join(root, "project", "s"):   wire.KindForbidden,
		"relative.jsonl":                      wire.KindForbidden,
		filepath.Join(root, "project") + "/.": wire.KindForbidden,
	} {
		p.ctl(h(wire.TTailOpen, "id", "x", "path", path))
		if m := p.got(wire.TTailError, byID(`"x"`)); m.Header.Kind != kind {
			t.Errorf("tail.open %s: kind %q, want %s", path, m.Header.Kind, kind)
		}
		p.ctl(h(wire.TFileRead, "rid", "y", "path", path, "len", 10))
		if m := p.got(wire.TFileError, byID(`"y"`)); m.Header.Kind != kind {
			t.Errorf("file.read %s: kind %q, want %s", path, m.Header.Kind, kind)
		}
	}
	p.ctl(h(wire.TFileList, "rid", "z", "dir", filepath.Dir(outside)))
	if m := p.got(wire.TFileListError, byID(`"z"`)); m.Header.Kind != wire.KindForbidden {
		t.Fatalf("file.list outside the roots: kind %q", m.Header.Kind)
	}
	p.alive2()
}
