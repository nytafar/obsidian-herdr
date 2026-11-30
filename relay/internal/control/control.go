// Package control is the protocol between the CLI and the running daemon
// over the control socket: one JSON request line, then one JSON response
// line (or, for pair with wait, a line per event). The socket is private to
// the user and the daemon also checks the peer's identity, so only the same
// user talks to it (package ctlsock: uid on Unix, SID on Windows).
package control

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"sync/atomic"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/ctlsock"
	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
)

// Ops.
const (
	OpStatus  = "status"
	OpDevices = "devices"
	OpRevoke  = "revoke"
	OpPair    = "pair"
	// OpStop asks the daemon to stop as it does on SIGTERM. `service
	// install` uses it on Windows, which has no signal to send it.
	OpStop = "stop"
)

// Request is one call.
type Request struct {
	Op   string `json:"op"`
	ID   string `json:"id,omitempty"`   // revoke
	Name string `json:"name,omitempty"` // pair
	Wait bool   `json:"wait,omitempty"` // pair
}

// Error is a failure with a code the CLI passes on.
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// DeviceSessions is a device with its live session count.
type DeviceSessions struct {
	devices.Device
	Sessions int `json:"sessions"`
}

// Response carries what each op returns; unused fields are omitted.
type Response struct {
	Error *Error `json:"error,omitempty"`

	// status
	Version   string `json:"version,omitempty"`
	Port      int    `json:"port,omitempty"`
	PublicKey string `json:"public_key,omitempty"`
	Sessions  int    `json:"sessions"`

	// devices
	Devices []DeviceSessions `json:"devices,omitempty"`

	// revoke
	Device        *DeviceSessions `json:"device,omitempty"`
	SessionsEnded int             `json:"sessions_ended"`

	// pair: Event is "invite", then with Wait "paired" (Device set) or "expired"
	Event     string    `json:"event,omitempty"`
	Secret    string    `json:"secret,omitempty"`
	InviteID  string    `json:"invite_id,omitempty"`
	ExpiresAt time.Time `json:"expires_at,omitzero"`
}

// ErrNotRunning: nothing listens on the control socket.
var ErrNotRunning = errors.New("the relay daemon is not running")

// Stream sends req and calls fn for each response line until fn returns
// false or the daemon closes the connection.
func Stream(path string, req Request, fn func(Response) bool) error {
	return StreamUntil(path, req, nil, fn)
}

// ErrStopped: StreamUntil's stop channel closed before the stream ended.
var ErrStopped = errors.New("stopped")

// StreamUntil is Stream that hangs up when stop closes, which the daemon
// sees as its waiter going away; it then returns ErrStopped. A nil stop
// never closes.
func StreamUntil(path string, req Request, stop <-chan struct{}, fn func(Response) bool) error {
	conn, err := ctlsock.Dial(path, 3*time.Second)
	if err != nil {
		if ctlsock.NotRunning(err) {
			return ErrNotRunning
		}
		return err
	}
	defer conn.Close()
	if stop != nil {
		var stopped atomic.Bool
		finished := make(chan struct{})
		defer close(finished)
		go func() {
			select {
			case <-stop:
				stopped.Store(true)
				conn.Close()
			case <-finished:
			}
		}()
		err := stream(conn, req, fn)
		if stopped.Load() {
			return ErrStopped
		}
		return err
	}
	return stream(conn, req, fn)
}

func stream(conn net.Conn, req Request, fn func(Response) bool) error {
	if err := json.NewEncoder(conn).Encode(req); err != nil {
		return err
	}
	sc := bufio.NewScanner(conn)
	sc.Buffer(make([]byte, 64*1024), 4<<20)
	for sc.Scan() {
		var r Response
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			return err
		}
		if r.Error != nil {
			return r.Error
		}
		if !fn(r) {
			return nil
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	return nil
}

// Call sends req and returns the first response.
func Call(path string, req Request) (Response, error) {
	var out Response
	got := false
	err := Stream(path, req, func(r Response) bool { out = r; got = true; return false })
	if err == nil && !got {
		err = errors.New("the daemon closed the control connection without answering")
	}
	return out, err
}
