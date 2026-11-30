//go:build windows

package ctlsock

import (
	"bufio"
	"errors"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"

	"github.com/nytafar/obsidian-herdr/relay/internal/perm"
)

func pipePath(t *testing.T) string { return filepath.Join(t.TempDir(), "c.sock") }

func TestPipeRoundTripAndPeer(t *testing.T) {
	path := pipePath(t)
	ln, err := Listen(path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan error, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			got <- err
			return
		}
		defer c.Close()
		line, err := bufio.NewReader(c).ReadString('\n')
		if err != nil {
			got <- err
			return
		}
		if err := CheckPeer(c); err != nil {
			got <- err
			return
		}
		c.Write([]byte("re:" + line))
		got <- nil
	}()
	c, err := Dial(path, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte("hi\n"))
	reply, _ := bufio.NewReader(c).ReadString('\n')
	if err := <-got; err != nil {
		t.Fatal(err)
	}
	if reply != "re:hi\n" {
		t.Fatalf("%q", reply)
	}
}

func acceptAll(ln interface {
	Accept() (net.Conn, error)
}) {
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			time.Sleep(100 * time.Millisecond)
			c.Close()
		}
	}()
}

func TestPipeDACLIsThisUserOnly(t *testing.T) {
	path := pipePath(t)
	ln, err := Listen(path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	acceptAll(ln)
	c, err := Dial(path, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	sd, err := windows.GetSecurityInfo(windows.Handle(c.(handled).Fd()), windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	me, _ := perm.UserSID()
	owner, _, _ := sd.Owner()
	if !windows.EqualSid(owner, me) {
		t.Fatalf("owner %v", owner)
	}
	// One allow entry, for this user; SDDL may print the SID as an alias
	// (LA for the built-in Administrator), so the entry's SID is compared.
	ctl, _, _ := sd.Control()
	dacl, _, err := sd.DACL()
	if err != nil || ctl&windows.SE_DACL_PROTECTED == 0 || dacl.AceCount != 1 {
		t.Fatalf("DACL %s (%v)", sd.String(), err)
	}
	var ace *windows.ACCESS_ALLOWED_ACE
	if err := windows.GetAce(dacl, 0, &ace); err != nil {
		t.Fatal(err)
	}
	if !windows.EqualSid((*windows.SID)(unsafe.Pointer(&ace.SidStart)), me) {
		t.Fatalf("DACL %s", sd.String())
	}
}

func TestSecondListenRefused(t *testing.T) {
	path := pipePath(t)
	ln, err := Listen(path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	acceptAll(ln)
	if _, err := Listen(path); err == nil || !strings.Contains(err.Error(), "already answers") {
		t.Fatalf("second listen: %v", err)
	}
}

// A pipe of our name that someone else made first: the daemon will not
// start on it, and the CLI will not talk to it. Owning it as Administrators
// stands in for another user; it needs an elevated test (CI's runners are).
func TestSquattedPipeRefused(t *testing.T) {
	path := pipePath(t)
	ln, err := winio.ListenPipe(PipeName(path), &winio.PipeConfig{SecurityDescriptor: "O:BAD:P(A;;GA;;;WD)"})
	if err != nil {
		t.Skipf("cannot make a pipe owned by Administrators here (not elevated?): %v", err)
	}
	defer ln.Close()
	acceptAll(ln)
	if _, err := Dial(path, time.Second); !errors.Is(err, ErrOtherUser) {
		t.Fatalf("dial: %v", err)
	}
	if l2, err := Listen(path); err == nil {
		l2.Close()
		t.Fatal("listened on a pipe someone else made")
	}
}

func TestNotRunning(t *testing.T) {
	_, err := Dial(pipePath(t), time.Second)
	if err == nil || !NotRunning(err) {
		t.Fatalf("%v", err)
	}
}
