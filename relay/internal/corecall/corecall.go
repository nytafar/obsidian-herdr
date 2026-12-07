// Package corecall makes the relay's own read-only calls to the core (the
// relay v2 spec, sections 4.1 and 5): one long-lived `hc connect` in plain
// mode, started on first use; a JSON-RPC line out, a line in, one call at a
// time. It holds no framing code, and the only hc text it reads is the
// reply line of a call it made.
//
// The methods are a fixed list of reads, because a call can ride in a
// handshake message that may be replayed.
package corecall

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"
)

// Allowed is every method a call may name.
var Allowed = map[string]bool{
	"terminal.list": true,
	"doc.get":       true,
	"server.status": true,
}

// Error kinds, as the wire names them.
const (
	KindNotEarly    = "not_early"
	KindBadParams   = "bad_params"
	KindCore        = "core"
	KindTimeout     = "timeout"
	KindUnavailable = "unavailable"
)

// Error is a call that gave no result. Code and Message are the core's own
// when Kind is KindCore.
type Error struct {
	Kind    string
	Code    int
	Message string
}

func (e *Error) Error() string { return e.Kind + ": " + e.Message }

// Proc is a running `hc connect`: its stdin, its stdout, and Stop, which
// ends it and returns when it is gone (closing Out's read with it).
type Proc struct {
	In   io.WriteCloser
	Out  io.Reader
	Stop func()
}

// MaxParams bounds a call's params as written.
const MaxParams = 4096

// maxReply bounds one reply line.
const maxReply = 32 << 20

// Caller runs calls on one plain-mode connection. The zero value needs
// Start; Timeout is 5 s when zero.
type Caller struct {
	// Start runs `hc connect`. It is called on first use and again after
	// the process has gone or a call has timed out.
	Start   func() (*Proc, error)
	Timeout time.Duration

	turn chan struct{} // one call at a time; made on first use
	once sync.Once

	// Guarded by turn.
	proc   *Proc
	lines  chan line
	gone   chan struct{} // closed when proc is dropped, so its reader ends
	nextID int64
	closed bool
}

type line struct {
	data []byte
	err  error
}

func (c *Caller) init() {
	c.once.Do(func() {
		c.turn = make(chan struct{}, 1)
		if c.Timeout == 0 {
			c.Timeout = 5 * time.Second
		}
	})
}

// Call runs one read-only call and returns the core's result, verbatim.
func (c *Caller) Call(method string, params json.RawMessage) (json.RawMessage, *Error) {
	if !Allowed[method] {
		return nil, &Error{Kind: KindNotEarly, Message: "not a read-only call the relay makes"}
	}
	p, ok := cleanParams(params)
	if !ok {
		return nil, &Error{Kind: KindBadParams, Message: "params must be a JSON object of at most 4096 bytes"}
	}
	c.init()
	deadline := time.NewTimer(c.Timeout)
	defer deadline.Stop()
	select {
	case c.turn <- struct{}{}:
	case <-deadline.C:
		return nil, &Error{Kind: KindTimeout, Message: "the core is busy"}
	}
	defer func() { <-c.turn }()
	if c.closed {
		return nil, &Error{Kind: KindUnavailable, Message: "relay shutting down"}
	}
	// A process kept from an earlier call may have died since (hc exits
	// with its core). The call that finds it dead starts another, once.
	for attempt := 0; ; attempt++ {
		fresh := c.proc == nil
		res, cerr, dead := c.attempt(method, p, deadline.C)
		if dead && !fresh && attempt == 0 {
			continue
		}
		return res, cerr
	}
}

// attempt makes the call on the running process, starting one if there is
// none. dead reports that the process went away before it answered.
func (c *Caller) attempt(method string, p json.RawMessage, deadline <-chan time.Time) (res json.RawMessage, cerr *Error, dead bool) {
	if c.proc == nil {
		proc, err := c.Start()
		if err != nil {
			return nil, &Error{Kind: KindUnavailable, Message: "hc not found or failed to start"}, false
		}
		c.proc = proc
		c.lines, c.gone = make(chan line, 1), make(chan struct{})
		go readLines(proc.Out, c.lines, c.gone)
	}
	c.nextID++
	id := c.nextID
	req, _ := json.Marshal(struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      int64           `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}{"2.0", id, method, p})
	if _, err := c.proc.In.Write(append(req, '\n')); err != nil {
		c.drop()
		return nil, &Error{Kind: KindUnavailable, Message: "hc went away"}, true
	}
	for {
		select {
		case ln := <-c.lines:
			if ln.err != nil {
				c.drop()
				return nil, &Error{Kind: KindUnavailable, Message: "hc went away"}, true
			}
			var rep struct {
				ID     json.RawMessage `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  *struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if json.Unmarshal(ln.data, &rep) != nil {
				continue // not a reply; the deadline bounds the wait
			}
			var got int64
			if json.Unmarshal(rep.ID, &got) != nil || got != id {
				continue // a notification, or an answer nobody waits for
			}
			if rep.Error != nil {
				return nil, &Error{Kind: KindCore, Code: rep.Error.Code, Message: rep.Error.Message}, false
			}
			if len(rep.Result) == 0 {
				return json.RawMessage("null"), nil, false
			}
			return rep.Result, nil, false
		case <-deadline:
			// The connection's state is unknown now; the next call starts over.
			c.drop()
			return nil, &Error{Kind: KindTimeout, Message: "the core did not answer in time"}, false
		}
	}
}

// drop ends the process. Caller holds the turn.
func (c *Caller) drop() {
	if c.proc != nil {
		proc := c.proc
		close(c.gone)
		c.proc, c.lines, c.gone = nil, nil, nil
		go proc.Stop()
	}
}

// Close ends the process and refuses further calls.
func (c *Caller) Close() {
	c.init()
	c.turn <- struct{}{}
	c.closed = true
	proc := c.proc
	if proc != nil {
		close(c.gone)
	}
	c.proc, c.lines, c.gone = nil, nil, nil
	<-c.turn
	if proc != nil {
		proc.Stop()
	}
}

// cleanParams returns params as one line of JSON: an object, or {} when
// absent. A raw message may hold newlines between its tokens, and a line is
// the unit of plain mode, so it is compacted.
func cleanParams(params json.RawMessage) (json.RawMessage, bool) {
	t := bytes.TrimSpace(params)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return json.RawMessage("{}"), true
	}
	if len(t) > MaxParams || t[0] != '{' || !json.Valid(t) {
		return nil, false
	}
	var buf bytes.Buffer
	if json.Compact(&buf, t) != nil || bytes.ContainsAny(buf.Bytes(), "\n\r") {
		return nil, false
	}
	return buf.Bytes(), true
}

// readLines sends each line of r, then the error that ended it. It stops
// when r does (Stop closes it) or when nobody listens any more.
func readLines(r io.Reader, out chan<- line, gone <-chan struct{}) {
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		data, err := readLine(br)
		select {
		case out <- line{data: data, err: err}:
		case <-gone:
			return
		}
		if err != nil {
			return
		}
	}
}

func readLine(br *bufio.Reader) ([]byte, error) {
	var buf []byte
	for {
		part, err := br.ReadSlice('\n')
		buf = append(buf, part...)
		if err == nil {
			return buf, nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
		if len(buf) > maxReply {
			return nil, errors.New("reply line too long")
		}
	}
}
