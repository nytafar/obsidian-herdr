package wire

// Protocol 2 (the relay v2 spec, section 4): one socket per phone carrying a
// control channel and several hc pipes. This file is what both sides must
// agree on byte for byte: the subprotocol and prologue, the hello payloads,
// the type byte of a transport message, and the control codec.

import (
	"bytes"
	"compress/flate"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"sync"

	"github.com/flynn/noise"
)

// Subprotocol2 is the WebSocket subprotocol of protocol 2.
const Subprotocol2 = "gjetr-relay.2"

// Prologue2 is protocol 2's Noise prologue, built like protocol 1's.
const Prologue2 = "gjetr-relay/2 " + Subprotocol2

// Protocols is what /status and `version --json` report.
var Protocols = []int{1, 2}

// CloseReplaced: a newer socket from the same device took this one's place.
// The phone does not redial on it.
const CloseReplaced = 4030

// Codex pipes (capability codex). In pipe.closed only, never on a socket.
const (
	// CloseCodexEnded: the App Server closed the connection, or stopped
	// reading it.
	CloseCodexEnded = 4012
	// CloseCodexRefused: codex.open named nothing the relay could verify
	// as a live managed Codex App Server on its own core; Kind says why.
	CloseCodexRefused = 4013
)

// Why a codex.open was refused (pipe.closed's kind, with CloseCodexRefused).
const (
	CodexBadTarget   = "bad_target"  // binding or gen malformed
	CodexNotFound    = "not_found"   // no App Server terminal of that binding on this core
	CodexRemote      = "remote"      // its App Server is on another machine
	CodexStale       = "stale"       // not the binding's live, newest generation
	CodexNotManaged  = "not_managed" // its labels or socket do not follow the managed rules
	CodexUnavailable = "unavailable" // the relay's own core call failed
	CodexUnreachable = "unreachable" // the socket did not answer
)

// PrologueFor returns the prologue of a protocol version (1 or 2).
func PrologueFor(proto int) string {
	if proto == 2 {
		return Prologue2
	}
	return Prologue
}

// IKConfigFor is IKConfig with the prologue of proto.
func IKConfigFor(proto int, initiator bool, static noise.DHKey, peerStatic []byte) noise.Config {
	c := IKConfig(initiator, static, peerStatic)
	c.Prologue = []byte(PrologueFor(proto))
	return c
}

// IKpsk2ConfigFor is IKpsk2Config with the prologue of proto.
func IKpsk2ConfigFor(proto int, initiator bool, static noise.DHKey, peerStatic, psk []byte) noise.Config {
	c := IKpsk2Config(initiator, static, peerStatic, psk)
	c.Prologue = []byte(PrologueFor(proto))
	return c
}

// Capabilities. Inside protocol 2 every feature is found by capability.
const (
	CapPipes   = "pipes"
	CapEarly   = "early"
	CapCall    = "call"
	CapTail    = "tail" // tail.*, file.read and file.list
	CapDeflate = "z.deflate-raw"
	// CapCodex: codex.open, a pipe to the App Server of a managed Codex
	// agent the relay verified on its own core.
	CapCodex = "codex"
)

// Hello2 is message 1's payload under protocol 2: protocol 1's fields and
// what rides with the handshake. Unknown fields are ignored.
type Hello2 struct {
	Device string `json:"device"`
	Client string `json:"client"`
	Mode   string `json:"mode"`
	Invite string `json:"invite,omitempty"`
	// TS is the phone's clock in milliseconds and never repeats; the relay
	// runs Early only when it is greater than the last one it accepted.
	TS    int64    `json:"ts,omitempty"`
	Caps  []string `json:"caps,omitempty"`
	Early *Early   `json:"early,omitempty"`
}

// Early is what a message 1 may ask for. A message 1 can be replayed, so
// nothing here has an effect beyond reading.
type Early struct {
	Calls []Call     `json:"calls,omitempty"`
	Tails []TailOpen `json:"tails,omitempty"`
	// Pipes is a hint: start this many `hc connect` children now.
	Pipes int `json:"pipes,omitempty"`
}

// Call is one read-only core call. ID is echoed as it came.
type Call struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

// TailOpen asks the relay to follow a file (tail.open, and early tails).
type TailOpen struct {
	ID      json.RawMessage `json:"id"`
	Path    string          `json:"path"`
	Epoch   *string         `json:"epoch,omitempty"`
	Offset  *int64          `json:"offset,omitempty"`
	Window  int             `json:"window,omitempty"`
	Partial bool            `json:"partial,omitempty"`
}

// Early answers in message 2.
const (
	EarlyOK    = "ok"
	EarlyStale = "stale"
	EarlyOff   = "off"
)

// Limits is what one socket may hold.
type Limits struct {
	Pipes int `json:"pipes"`
	Tails int `json:"tails"`
	Chunk int `json:"chunk"`
}

// Reply2 is message 2's payload under protocol 2.
type Reply2 struct {
	Relay    string   `json:"relay"`
	DeviceID string   `json:"device_id"`
	Caps     []string `json:"caps"`
	Early    string   `json:"early"`
	// TS comes with EarlyStale: the greatest ts accepted for this device.
	TS     int64  `json:"ts,omitempty"`
	Limits Limits `json:"limits"`
}

// Type bytes: the first byte of every transport plaintext.
const (
	TypeControl = 0x00
	// pipe n's data has type byte TypePipeBase+n, n from 1 to MaxPipeNumber.
	TypePipeBase  = 0x10
	MaxPipeNumber = 15
)

// PipeType is the type byte of pipe n's data.
func PipeType(n int) byte { return byte(TypePipeBase + n) }

// PipeOf returns the pipe a type byte carries data for.
func PipeOf(b byte) (int, bool) {
	if b > TypePipeBase && b <= TypePipeBase+MaxPipeNumber {
		return int(b) - TypePipeBase, true
	}
	return 0, false
}

// Control flags.
const (
	FlagDeflate = 0x01 // the body is deflate-raw
	FlagMore    = 0x02 // the body continues in the next part
)

// controlOverhead is the type byte, the flags and the header's length.
const controlOverhead = 4

// MaxHeader is the longest control header (hlen is a u16).
const MaxHeader = 0xffff

// MaxJoinedBody bounds a body put together from parts, and an inflated one.
const MaxJoinedBody = 16 << 20

// CompressFrom is the smallest body worth compressing.
const CompressFrom = 256

// Control message names.
const (
	TPipeOpen   = "pipe.open"
	TPipeClose  = "pipe.close"
	TPipeOpened = "pipe.opened"
	TPipeClosed = "pipe.closed"
	// TCodexOpen opens a pipe to a managed Codex App Server's socket
	// (capability codex). It is answered as pipe.open is.
	TCodexOpen = "codex.open"

	TCall       = "call"
	TCallResult = "call.result"
	TCallError  = "call.error"

	TTailOpen   = "tail.open"
	TTailPause  = "tail.pause"
	TTailResume = "tail.resume"
	TTailClose  = "tail.close"
	TTailData   = "tail.data"
	TTailError  = "tail.error"

	TTailBefore      = "tail.before"
	TTailBeforeData  = "tail.before.data"
	TTailBeforeError = "tail.before.error"

	TFileRead      = "file.read"
	TFileData      = "file.data"
	TFileError     = "file.error"
	TFileList      = "file.list"
	TFileListData  = "file.list.data"
	TFileListError = "file.list.error"

	TPing        = "ping"
	TPong        = "pong"
	TUnsupported = "unsupported"
)

// Error kinds in call.error, tail.error and the file errors.
const (
	KindNotEarly    = "not_early"
	KindBadParams   = "bad_params"
	KindCore        = "core"
	KindTimeout     = "timeout"
	KindUnavailable = "unavailable"

	KindForbidden = "forbidden"
	KindNotFound  = "not_found"
	KindIO        = "io"
	KindLimit     = "limit"
	KindGone      = "gone"
	KindBadOffset = "bad_offset"
	KindTooLarge  = "too_large"
)

// Header is a control header as either side reads it: every field any
// message uses, so one decode serves them all. Unknown fields are ignored.
type Header struct {
	T    string          `json:"t"`
	ID   json.RawMessage `json:"id,omitempty"`
	RID  json.RawMessage `json:"rid,omitempty"`
	Pipe int             `json:"pipe,omitempty"`

	// codex.open: the managed Codex binding and its App Server's generation.
	Binding string `json:"binding,omitempty"`
	Gen     int64  `json:"gen,omitempty"`

	N    json.RawMessage `json:"n,omitempty"`
	Of   string          `json:"of,omitempty"`
	Part int             `json:"part,omitempty"`

	// pipe.closed, the errors
	Code    int    `json:"code,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Kind    string `json:"kind,omitempty"`
	Message string `json:"message,omitempty"`

	// call
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`

	// tail.open, tail.before, file.read, file.list
	Path    string  `json:"path,omitempty"`
	Epoch   *string `json:"epoch,omitempty"`
	Offset  *int64  `json:"offset,omitempty"`
	Window  int     `json:"window,omitempty"`
	Partial bool    `json:"partial,omitempty"`
	Before  int64   `json:"before,omitempty"`
	Bytes   int64   `json:"bytes,omitempty"`
	Len     int64   `json:"len,omitempty"`
	Dir     string  `json:"dir,omitempty"`

	// tail.data, tail.before.data, file.data
	Start   int64 `json:"start,omitempty"`
	End     int64 `json:"end,omitempty"`
	Line    int64 `json:"line,omitempty"`
	Restart bool  `json:"restart,omitempty"`
	Cont    bool  `json:"cont,omitempty"`
	EOF     bool  `json:"eof,omitempty"`
}

// The relay's messages, each with exactly its fields. Fields the spec lists
// without a question mark are always written, zero or not.

// PipeMsg is pipe.opened and pipe.closed. Kind says why a codex.open was
// refused (the Codex kinds below).
type PipeMsg struct {
	T      string `json:"t"`
	Pipe   int    `json:"pipe"`
	Code   int    `json:"code,omitempty"`
	Reason string `json:"reason,omitempty"`
	Kind   string `json:"kind,omitempty"`
}

// IDMsg is call.result, file.list.data (by RID) and the like: a name and
// the id it answers.
type IDMsg struct {
	T   string          `json:"t"`
	ID  json.RawMessage `json:"id,omitempty"`
	RID json.RawMessage `json:"rid,omitempty"`
}

// ErrorMsg is call.error, tail.error and the request errors.
type ErrorMsg struct {
	T       string          `json:"t"`
	ID      json.RawMessage `json:"id,omitempty"`
	RID     json.RawMessage `json:"rid,omitempty"`
	Kind    string          `json:"kind"`
	Code    int             `json:"code,omitempty"`
	Message string          `json:"message,omitempty"`
}

// DataMsg is tail.data, tail.before.data and file.data.
type DataMsg struct {
	T       string          `json:"t"`
	ID      json.RawMessage `json:"id,omitempty"`
	RID     json.RawMessage `json:"rid,omitempty"`
	Epoch   *string         `json:"epoch,omitempty"`
	Start   int64           `json:"start"`
	End     int64           `json:"end"`
	Line    *int64          `json:"line,omitempty"`
	Restart bool            `json:"restart,omitempty"`
	Cont    bool            `json:"cont,omitempty"`
	EOF     bool            `json:"eof"`
	Partial bool            `json:"partial,omitempty"`
}

// PongMsg answers ping; N is the ping's own.
type PongMsg struct {
	T string          `json:"t"`
	N json.RawMessage `json:"n,omitempty"`
}

// UnsupportedMsg answers a control message the relay does not know, or one
// that set a flag. Of is that message's name; its id or rid come back too.
type UnsupportedMsg struct {
	T   string          `json:"t"`
	Of  string          `json:"of"`
	ID  json.RawMessage `json:"id,omitempty"`
	RID json.RawMessage `json:"rid,omitempty"`
}

// ErrControl is a control message that cannot be read.
var ErrControl = errors.New("malformed control message")

// ParseControl splits a control plaintext (type byte included) into its
// flags, header bytes and body. The slices alias pt.
func ParseControl(pt []byte) (flags byte, header, body []byte, err error) {
	if len(pt) < controlOverhead || pt[0] != TypeControl {
		return 0, nil, nil, ErrControl
	}
	hlen := int(binary.LittleEndian.Uint16(pt[2:4]))
	if hlen == 0 || controlOverhead+hlen > len(pt) {
		return 0, nil, nil, ErrControl
	}
	return pt[1], pt[controlOverhead : controlOverhead+hlen], pt[controlOverhead+hlen:], nil
}

// appendControl writes one control plaintext.
func appendControl(flags byte, header, body []byte) []byte {
	out := make([]byte, controlOverhead, controlOverhead+len(header)+len(body))
	out[0] = TypeControl
	out[1] = flags
	binary.LittleEndian.PutUint16(out[2:4], uint16(len(header)))
	out = append(out, header...)
	return append(out, body...)
}

// EncodeControl builds the transport plaintexts of one control message:
// one, or several parts when the body does not fit (each part repeats the
// header with "part" added, and all but the last set FlagMore). With
// compress, a body of CompressFrom bytes or more is deflated when that
// makes it smaller, whole, before any split.
func EncodeControl(header any, body []byte, compress bool) ([][]byte, error) {
	h, err := json.Marshal(header)
	if err != nil {
		return nil, err
	}
	if len(h) < 2 || h[0] != '{' || len(h) > MaxHeader-32 {
		return nil, ErrControl
	}
	var flags byte
	if compress && len(body) >= CompressFrom {
		if z := Deflate(body); len(z) < len(body) {
			body, flags = z, FlagDeflate
		}
	}
	if controlOverhead+len(h)+len(body) <= MaxPlaintext {
		return [][]byte{appendControl(flags, h, body)}, nil
	}
	var out [][]byte
	for part := 0; ; part++ {
		// {"t":…} becomes {"t":…,"part":n}
		ph := make([]byte, 0, len(h)+16)
		ph = append(ph, h[:len(h)-1]...)
		ph = append(ph, `,"part":`...)
		ph = strconv.AppendInt(ph, int64(part), 10)
		ph = append(ph, '}')
		room := MaxPlaintext - controlOverhead - len(ph)
		if len(body) <= room {
			return append(out, appendControl(flags, ph, body)), nil
		}
		out = append(out, appendControl(flags|FlagMore, ph, body[:room]))
		body = body[room:]
	}
}

var deflaters = sync.Pool{New: func() any {
	w, _ := flate.NewWriter(io.Discard, 5)
	return w
}}

// Deflate returns p as one deflate-raw stream with no shared state.
func Deflate(p []byte) []byte {
	var buf bytes.Buffer
	buf.Grow(len(p)/3 + 64)
	w := deflaters.Get().(*flate.Writer)
	w.Reset(&buf)
	w.Write(p) //nolint:errcheck // a bytes.Buffer does not fail
	w.Close()  //nolint:errcheck
	deflaters.Put(w)
	return buf.Bytes()
}

// Inflate reads one deflate-raw stream of at most max bytes inflated.
func Inflate(p []byte, max int) ([]byte, error) {
	r := flate.NewReader(bytes.NewReader(p))
	defer r.Close()
	out, err := io.ReadAll(io.LimitReader(r, int64(max)+1))
	if err != nil {
		return nil, err
	}
	if len(out) > max {
		return nil, errors.New("inflated body too large")
	}
	return out, nil
}

// Joiner puts split control bodies back together on the reading side, keyed
// by the message's name and id. It is the test client's and a Go client's
// tool; the relay never receives bodies.
type Joiner struct {
	parts map[string][]byte
}

// Add takes one parsed control message. It returns the whole body once the
// last part is in (inflated when FlagDeflate is set), and done=false while
// more parts are due.
func (j *Joiner) Add(flags byte, h Header, body []byte) (whole []byte, done bool, err error) {
	key := h.T + "\x00" + string(h.ID) + "\x00" + string(h.RID)
	if flags&FlagMore != 0 || h.Part > 0 {
		if j.parts == nil {
			j.parts = map[string][]byte{}
		}
		joined := append(j.parts[key], body...)
		if len(joined) > MaxJoinedBody {
			delete(j.parts, key)
			return nil, false, errors.New("joined body too large")
		}
		if flags&FlagMore != 0 {
			j.parts[key] = joined
			return nil, false, nil
		}
		delete(j.parts, key)
		body = joined
	}
	if flags&FlagDeflate != 0 {
		body, err = Inflate(body, MaxJoinedBody)
		if err != nil {
			return nil, false, err
		}
	}
	return body, true, nil
}
