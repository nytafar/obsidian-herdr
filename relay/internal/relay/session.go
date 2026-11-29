package relay

import (
	"bufio"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"

	"github.com/nytafar/obsidian-herdr/relay/internal/handshake"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
	"github.com/nytafar/obsidian-herdr/relay/internal/wsconn"
)

// session is one authenticated WebSocket and its one `hc connect` child.
// When either side ends, the other ends too: the socket closing stops hc
// (stdin closed, SIGTERM after TermAfter, SIGKILL after KillAfter); hc
// exiting closes the socket with 4010.
type session struct {
	srv    *Server
	device string
	conn   *wsconn.Conn
	recv   *noise.CipherState
	send   *noise.CipherState

	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *os.File

	endOnce  sync.Once
	ended    chan struct{} // closed by end
	exited   chan struct{} // closed when hc has been reaped
	closing  sync.WaitGroup
	endCode  int
	endWhy   string
	exitDesc string
}

func newSession(srv *Server, device string, conn *wsconn.Conn) *session {
	return &session{srv: srv, device: device, conn: conn, ended: make(chan struct{}), exited: make(chan struct{})}
}

// start runs hc. On error nothing is left running.
func (s *session) start(hcPath string) error {
	cmd := exec.Command(hcPath, "connect")
	cmd.Env = os.Environ()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		stdin.Close()
		return err
	}
	cmd.Stdout = outW
	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		outR.Close()
		outW.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		outR.Close()
		outW.Close()
		return err
	}
	outW.Close() // hc holds the only write end now
	s.cmd, s.stdin, s.stdout = cmd, stdin, outR
	go s.logStderr(stderr)
	return nil
}

// run moves bytes both ways until the session ends, then waits for hc.
func (s *session) run() {
	pumpOut := make(chan struct{})
	go s.fromHC(pumpOut)
	go s.toHC()
	go func() {
		err := s.cmd.Wait()
		s.exitDesc = describeExit(err)
		close(s.exited)
		// Give the stdout pump a moment to send what hc wrote last, then
		// unblock it in case a grandchild still holds the pipe.
		select {
		case <-pumpOut:
		case <-time.After(time.Second):
			s.stdout.Close()
			<-pumpOut
		}
		s.end(wire.CloseHcExited, "hc exited", true)
	}()
	<-s.ended
	s.stopHC()
	<-s.exited
	<-pumpOut
	s.stdout.Close()
	s.closing.Wait()
}

// end ends the session once: it closes the socket (with code when send is
// true; at once otherwise, because the peer is gone) and lets run stop hc.
func (s *session) end(code int, why string, send bool) {
	s.endOnce.Do(func() {
		s.endCode, s.endWhy = code, why
		s.closing.Add(1)
		go func() {
			defer s.closing.Done()
			if send {
				s.conn.WS.Close(websocket.StatusCode(code), why) //nolint:errcheck
			} else {
				s.conn.WS.CloseNow() //nolint:errcheck
			}
		}()
		close(s.ended)
	})
}

// stopHC closes hc's stdin, then signals its process group if it lingers.
func (s *session) stopHC() {
	s.stdin.Close()
	term := time.NewTimer(s.srv.TermAfter)
	defer term.Stop()
	kill := time.NewTimer(s.srv.KillAfter)
	defer kill.Stop()
	for {
		select {
		case <-s.exited:
			return
		case <-term.C:
			syscall.Kill(-s.cmd.Process.Pid, syscall.SIGTERM) //nolint:errcheck
		case <-kill.C:
			syscall.Kill(-s.cmd.Process.Pid, syscall.SIGKILL) //nolint:errcheck
		}
	}
}

// toHC decrypts what the phone sends and writes it to hc's stdin.
func (s *session) toHC() {
	for {
		ct, err := s.conn.ReadMessage()
		if errors.Is(err, handshake.ErrNotBinary) {
			s.end(wire.CloseProtocol, "text message", true)
			return
		}
		if err != nil {
			s.end(wire.CloseNormal, "peer closed", false)
			return
		}
		if len(ct) > wire.MaxMessage {
			s.end(wire.CloseProtocol, "message too long", true)
			return
		}
		pt, err := s.recv.Decrypt(nil, nil, ct)
		if err != nil {
			s.end(wire.CloseProtocol, "transport message does not decrypt", true)
			return
		}
		if len(pt) == 0 {
			s.end(wire.CloseProtocol, "empty message", true)
			return
		}
		if _, err := s.stdin.Write(pt); err != nil {
			return // hc is gone; the exit watcher ends the session with 4010
		}
	}
}

// fromHC reads hc's stdout and sends each chunk as one transport message.
func (s *session) fromHC(done chan<- struct{}) {
	defer close(done)
	buf := make([]byte, wire.MaxPlaintext)
	for {
		n, err := s.stdout.Read(buf)
		if n > 0 {
			ct, eerr := s.send.Encrypt(nil, nil, buf[:n])
			if eerr != nil {
				s.end(wire.CloseInternal, "encrypt", true)
				return
			}
			if werr := s.conn.WriteMessage(ct); werr != nil {
				s.end(wire.CloseNormal, "peer gone", false)
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *session) logStderr(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 4096), 64*1024)
	for sc.Scan() {
		line := sc.Text()
		if len(line) > 500 {
			line = line[:500] + "…"
		}
		s.srv.Log.Info("hc stderr", "device", s.device, "line", line)
	}
}

func describeExit(err error) string {
	var ee *exec.ExitError
	switch {
	case err == nil:
		return "exit 0"
	case errors.As(err, &ee):
		return ee.String()
	default:
		return err.Error()
	}
}
