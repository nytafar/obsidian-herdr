package relay

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/control"
	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// ListenControl listens on the control socket at path, mode 0600. A socket
// file nobody answers on is stale and replaced; one that answers means a
// daemon is already running, which is an error.
func ListenControl(path string) (net.Listener, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
		c.Close()
		return nil, fmt.Errorf("a relay daemon already answers on %s", path)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	old := syscall.Umask(0o177) // the socket is created 0600, never briefly wider
	ln, err := net.Listen("unix", path)
	syscall.Umask(old)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

// ServeControl answers CLI requests on ln until ctx ends.
func (s *Server) ServeControl(ctx context.Context, ln net.Listener) {
	s.init()
	go func() {
		<-ctx.Done()
		ln.Close()
	}()
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go s.handleControl(ctx, c)
	}
}

func (s *Server) handleControl(ctx context.Context, c net.Conn) {
	defer c.Close()
	uc, ok := c.(*net.UnixConn)
	if !ok {
		return
	}
	uid, err := peerUID(uc)
	if err != nil || uid != os.Getuid() {
		s.Log.Warn("control connection from another user refused")
		return
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second)) //nolint:errcheck
	r := bufio.NewReader(c)
	line, err := r.ReadBytes('\n')
	if err != nil {
		return
	}
	c.SetReadDeadline(time.Time{}) //nolint:errcheck
	var req control.Request
	enc := json.NewEncoder(c)
	if err := json.Unmarshal(line, &req); err != nil {
		enc.Encode(errResp("bad_request", "request is not JSON")) //nolint:errcheck
		return
	}
	switch req.Op {
	case control.OpStatus:
		_, total := s.SessionCounts()
		enc.Encode(control.Response{Version: s.Version, Port: s.Port, PublicKey: wire.EncodeKey(s.Static.Public), Sessions: total}) //nolint:errcheck
	case control.OpDevices:
		list, err := s.devicesWithSessions()
		if err != nil {
			enc.Encode(errResp("devices_unreadable", err.Error())) //nolint:errcheck
			return
		}
		enc.Encode(control.Response{Devices: list}) //nolint:errcheck
	case control.OpRevoke:
		enc.Encode(s.revoke(req.ID)) //nolint:errcheck
	case control.OpPair:
		s.pair(ctx, c, r, enc, req)
	default:
		enc.Encode(errResp("bad_request", "unknown op")) //nolint:errcheck
	}
}

func errResp(code, msg string) control.Response {
	return control.Response{Error: &control.Error{Code: code, Message: msg}}
}

func (s *Server) devicesWithSessions() ([]control.DeviceSessions, error) {
	list, err := s.Devices.List()
	if err != nil {
		return nil, err
	}
	counts, _ := s.SessionCounts()
	out := make([]control.DeviceSessions, 0, len(list))
	for _, d := range list {
		out = append(out, control.DeviceSessions{Device: d, Sessions: counts[d.ID]})
	}
	return out, nil
}

// Revoke marks the device revoked and ends its live sessions with 4002.
func (s *Server) revoke(id string) control.Response {
	dev, err := s.Devices.Revoke(id)
	if errors.Is(err, devices.ErrUnknown) {
		return errResp("unknown_device", "no device with id "+fmt.Sprintf("%q", id))
	}
	if err != nil {
		return errResp("devices_unwritable", err.Error())
	}
	n := s.EndDevice(dev.ID, wire.CloseRevoked, "device revoked")
	s.Log.Info("revoke", "device", dev.ID, "sessions_ended", n)
	return control.Response{Device: &control.DeviceSessions{Device: dev}, SessionsEnded: n}
}

func (s *Server) pair(ctx context.Context, c net.Conn, r *bufio.Reader, enc *json.Encoder, req control.Request) {
	inv, done, err := s.Invites.Create(req.Name)
	if err != nil {
		enc.Encode(errResp("bad_request", err.Error())) //nolint:errcheck
		return
	}
	s.Log.Info("invite made", "expires_at", inv.ExpiresAt.UTC().Format(time.RFC3339))
	err = enc.Encode(control.Response{
		Event:     "invite",
		Secret:    base64.RawURLEncoding.EncodeToString(inv.Secret),
		InviteID:  inv.ID,
		ExpiresAt: inv.ExpiresAt.UTC().Truncate(time.Second),
		PublicKey: wire.EncodeKey(s.Static.Public),
	})
	if err != nil || !req.Wait {
		return
	}
	gone := make(chan struct{})
	go func() {
		r.ReadByte() //nolint:errcheck // returns when the CLI hangs up
		close(gone)
	}()
	timer := time.NewTimer(time.Until(inv.ExpiresAt))
	defer timer.Stop()
	select {
	case o := <-done:
		if o.Device != nil {
			enc.Encode(control.Response{Event: "paired", Device: &control.DeviceSessions{Device: *o.Device}}) //nolint:errcheck
			return
		}
		enc.Encode(control.Response{Event: "expired"}) //nolint:errcheck
	case <-timer.C:
		// A pairing that spent the invite just before expiry may still be
		// storing its device.
		select {
		case o := <-done:
			if o.Device != nil {
				enc.Encode(control.Response{Event: "paired", Device: &control.DeviceSessions{Device: *o.Device}}) //nolint:errcheck
				return
			}
		case <-time.After(time.Second):
		}
		enc.Encode(control.Response{Event: "expired"}) //nolint:errcheck
	case <-gone:
		// The desktop cancelled or went away: the code it showed must not
		// pair anything now that nobody is watching.
		s.Invites.Cancel(inv.ID)
		s.Log.Info("invite cancelled")
	case <-ctx.Done():
		s.Invites.Cancel(inv.ID)
	}
}
