//go:build windows

package ctlsock

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"runtime"
	"strings"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"

	"github.com/nytafar/obsidian-herdr/relay/internal/perm"
)

// CheckAfterRead: Windows lets a pipe server impersonate its client only
// once it has read from the pipe, so the daemon reads the request line
// first, then checks, then acts.
const CheckAfterRead = true

const pipePrefix = `\\.\pipe\`

// PipeName is the pipe for path: path itself when it names a pipe, else a
// pipe named after it (a hash of the path), so a socket path given for a
// test or a second relay maps to a pipe of its own.
func PipeName(path string) string {
	if strings.HasPrefix(strings.ToLower(path), pipePrefix) {
		return path
	}
	sum := sha256.Sum256([]byte(strings.ToLower(path)))
	return pipePrefix + "gjetr-relay-" + hex.EncodeToString(sum[:8])
}

// Listen creates the control pipe. A daemon that already answers there is
// an error; so is a pipe of that name that does not answer, since only its
// maker can have made it and the name is ours.
func Listen(path string) (net.Listener, error) {
	name := PipeName(path)
	if c, err := Dial(path, time.Second); err == nil {
		c.Close()
		return nil, fmt.Errorf("a relay daemon already answers on %s", name)
	}
	sid, err := perm.UserSID()
	if err != nil {
		return nil, err
	}
	// Owned by this user; only this user may open it. GA is every right on
	// the pipe; nothing else is granted, and P keeps inherited entries out.
	sddl := "O:" + sid.String() + "D:P(A;;GA;;;" + sid.String() + ")"
	ln, err := winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: sddl})
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY) {
			return nil, fmt.Errorf("the pipe %s exists already and does not answer as a relay: another process holds the name (%w)", name, err)
		}
		return nil, err
	}
	return ln, nil
}

// Dial connects to the daemon's pipe, letting the daemon identify (never
// impersonate) this user, and refuses a pipe this user does not own.
func Dial(path string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	c, err := winio.DialPipeAccessImpLevel(ctx, PipeName(path), windows.GENERIC_READ|windows.GENERIC_WRITE, winio.PipeImpLevelIdentification)
	if err != nil {
		return nil, err
	}
	if err := checkOwner(c); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

type handled interface{ Fd() uintptr }

// checkOwner: the pipe's owner, which only its creator can set to this
// user's SID, is this user.
func checkOwner(c net.Conn) error {
	h, ok := c.(handled)
	if !ok {
		return errors.New("control pipe: no handle")
	}
	sd, err := windows.GetSecurityInfo(windows.Handle(h.Fd()), windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("control pipe: reading its owner: %w", err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("control pipe: reading its owner: %w", err)
	}
	me, err := perm.UserSID()
	if err != nil {
		return err
	}
	if owner == nil || !windows.EqualSid(owner, me) {
		return fmt.Errorf("the control pipe is owned by another user: %w", ErrOtherUser)
	}
	return nil
}

// NotRunning reports whether a Dial error means nobody listens: the pipe
// does not exist.
func NotRunning(err error) bool {
	return errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}

// CheckPeer returns nil when the client on the other end of c runs as this
// user: the daemon impersonates it at the identification level the CLI
// dials with, reads the token's user, and reverts. Call it after reading
// from c.
func CheckPeer(c net.Conn) error {
	h, ok := c.(handled)
	if !ok {
		return ErrOtherUser
	}
	me, err := perm.UserSID()
	if err != nil {
		return err
	}
	sid, err := clientSID(windows.Handle(h.Fd()))
	if err != nil {
		return err
	}
	if !windows.EqualSid(sid, me) {
		return ErrOtherUser
	}
	return nil
}

var procImpersonateNamedPipeClient = windows.NewLazySystemDLL("advapi32.dll").NewProc("ImpersonateNamedPipeClient")

// impersonateNamedPipeClient is advapi32's ImpersonateNamedPipeClient,
// which x/sys/windows does not wrap.
func impersonateNamedPipeClient(h windows.Handle) error {
	r, _, err := procImpersonateNamedPipeClient.Call(uintptr(h))
	if r == 0 {
		return err
	}
	return nil
}

func clientSID(h windows.Handle) (*windows.SID, error) {
	// Impersonation is per thread: hold this one until we have reverted.
	runtime.LockOSThread()
	if err := impersonateNamedPipeClient(h); err != nil {
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("control pipe: identifying the client: %w", err)
	}
	var tok windows.Token
	oerr := windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &tok)
	if err := windows.RevertToSelf(); err != nil {
		// Leave the thread locked: Go ends it with this goroutine, so the
		// impersonation never runs anything else.
		if oerr == nil {
			tok.Close()
		}
		return nil, fmt.Errorf("control pipe: reverting: %w", err)
	}
	runtime.UnlockOSThread()
	if oerr != nil {
		return nil, fmt.Errorf("control pipe: the client's token: %w", oerr)
	}
	defer tok.Close()
	tu, err := tok.GetTokenUser()
	if err != nil {
		return nil, err
	}
	return tu.User.Sid.Copy()
}
