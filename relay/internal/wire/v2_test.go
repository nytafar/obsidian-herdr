package wire

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"strings"
	"testing"
)

func TestPrologue2IsPinned(t *testing.T) {
	if Prologue2 != "gjetr-relay/2 gjetr-relay.2" || PrologueFor(2) != Prologue2 || PrologueFor(1) != Prologue {
		t.Fatalf("prologues %q %q", PrologueFor(1), PrologueFor(2))
	}
}

func TestPipeTypeBytes(t *testing.T) {
	if PipeType(1) != 0x11 || PipeType(15) != 0x1f {
		t.Fatalf("pipe type bytes %#x %#x", PipeType(1), PipeType(15))
	}
	for b := 0; b < 256; b++ {
		n, ok := PipeOf(byte(b))
		if want := b >= 0x11 && b <= 0x1f; ok != want || (ok && n != b-0x10) {
			t.Fatalf("PipeOf(%#x) = %d, %v", b, n, ok)
		}
	}
}

func parse(t *testing.T, pt []byte) (byte, Header, []byte) {
	t.Helper()
	flags, hb, body, err := ParseControl(pt)
	if err != nil {
		t.Fatal(err)
	}
	var h Header
	if err := json.Unmarshal(hb, &h); err != nil {
		t.Fatal(err)
	}
	return flags, h, body
}

func TestControlLayout(t *testing.T) {
	msgs, err := EncodeControl(PongMsg{T: TPong, N: json.RawMessage("7")}, nil, true)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("%v %d", err, len(msgs))
	}
	want := `{"t":"pong","n":7}`
	m := msgs[0]
	if m[0] != 0x00 || m[1] != 0 || int(m[2])|int(m[3])<<8 != len(want) || string(m[4:]) != want {
		t.Fatalf("layout % x", m)
	}
}

func TestSmallBodyIsNeverCompressedOrSplit(t *testing.T) {
	body := bytes.Repeat([]byte("a"), CompressFrom-1)
	msgs, _ := EncodeControl(IDMsg{T: TCallResult, ID: json.RawMessage(`"l"`)}, body, true)
	flags, h, got := parse(t, msgs[0])
	if len(msgs) != 1 || flags != 0 || h.Part != 0 || !bytes.Equal(got, body) {
		t.Fatalf("flags %d parts %d", flags, len(msgs))
	}
}

func TestCompressibleBodyRoundTrips(t *testing.T) {
	body := []byte(strings.Repeat(`{"address":"t1","status":"working"},`, 4000)) // 144 KB
	msgs, _ := EncodeControl(IDMsg{T: TCallResult, ID: json.RawMessage(`"l"`)}, body, true)
	if len(msgs) != 1 {
		t.Fatalf("a body that deflates into one message was split in %d", len(msgs))
	}
	var j Joiner
	flags, h, part := parse(t, msgs[0])
	if flags != FlagDeflate {
		t.Fatalf("flags %d", flags)
	}
	whole, done, err := j.Add(flags, h, part)
	if err != nil || !done || !bytes.Equal(whole, body) {
		t.Fatalf("round trip: %v done %v", err, done)
	}
}

func TestIncompressibleBodyIsSentPlain(t *testing.T) {
	body := make([]byte, 4000)
	rand.Read(body)
	msgs, _ := EncodeControl(IDMsg{T: TFileListData, RID: json.RawMessage("1")}, body, true)
	if flags, _, got := parse(t, msgs[0]); flags != 0 || !bytes.Equal(got, body) {
		t.Fatalf("flags %d", flags)
	}
}

func TestLargeBodyIsSplitAndJoined(t *testing.T) {
	for _, compress := range []bool{false, true} {
		body := make([]byte, 200_000)
		rand.Read(body) // does not deflate, so it is split either way
		if compress {
			body = append(body, bytes.Repeat([]byte("x"), 300_000)...)
		}
		msgs, err := EncodeControl(IDMsg{T: TCallResult, ID: json.RawMessage(`"l"`)}, body, compress)
		if err != nil || len(msgs) < 4 {
			t.Fatalf("compress %v: %v, %d parts", compress, err, len(msgs))
		}
		var j Joiner
		for i, m := range msgs {
			if len(m) > MaxPlaintext {
				t.Fatalf("part %d is %d bytes", i, len(m))
			}
			flags, h, part := parse(t, m)
			if h.Part != i || h.T != TCallResult || string(h.ID) != `"l"` {
				t.Fatalf("part %d header %+v", i, h)
			}
			if last := i == len(msgs)-1; (flags&FlagMore != 0) == last {
				t.Fatalf("part %d of %d flags %d", i, len(msgs), flags)
			}
			if (flags&FlagDeflate != 0) != compress {
				t.Fatalf("part %d deflate flag %d, compress %v", i, flags, compress)
			}
			whole, done, err := j.Add(flags, h, part)
			if err != nil {
				t.Fatal(err)
			}
			if done != (i == len(msgs)-1) {
				t.Fatalf("done at part %d", i)
			}
			if done && !bytes.Equal(whole, body) {
				t.Fatal("joined body differs")
			}
		}
	}
}

func TestParseControlRefusesMalformed(t *testing.T) {
	for _, pt := range [][]byte{nil, {0}, {0, 0, 1}, {0, 0, 0, 0}, {0, 0, 9, 0, '{', '}'}, {0x11, 0, 2, 0, '{', '}'}} {
		if _, _, _, err := ParseControl(pt); err == nil {
			t.Fatalf("% x parsed", pt)
		}
	}
}

func TestInflateIsBounded(t *testing.T) {
	z := Deflate(make([]byte, 1<<20))
	if _, err := Inflate(z, 1<<19); err == nil {
		t.Fatal("a megabyte inflated past a half-megabyte bound")
	}
	if out, err := Inflate(z, 1<<20); err != nil || len(out) != 1<<20 {
		t.Fatalf("%v %d", err, len(out))
	}
}

func TestHello2ReadsProtocol1Fields(t *testing.T) {
	var h Hello2
	in := `{"device":"Pixel","client":"gjetr 0.11.0","mode":"session","ts":1796341200123,"caps":["pipes","tail"],"future":1,
		"early":{"calls":[{"id":"l","method":"terminal.list","params":{"all":true}}],"tails":[{"id":1,"path":"/x","epoch":"abc","offset":5,"window":262144}],"pipes":1}}`
	if err := json.Unmarshal([]byte(in), &h); err != nil {
		t.Fatal(err)
	}
	if h.Device != "Pixel" || h.Mode != ModeSession || h.TS != 1796341200123 || len(h.Early.Calls) != 1 || string(h.Early.Calls[0].ID) != `"l"` ||
		*h.Early.Tails[0].Offset != 5 || *h.Early.Tails[0].Epoch != "abc" || string(h.Early.Tails[0].ID) != "1" {
		t.Fatalf("%+v", h)
	}
}
