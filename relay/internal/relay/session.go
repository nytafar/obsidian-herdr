package relay

import (
	"bufio"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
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
	tree   procTree // hc's process group (Unix) or job (Windows)
	stdin  io.WriteCloser
	stdout *os.File

	endOnce  sync.Once
	ended    chan struct{} // closed by end
	exited   chan struct{} // closed when hc has been reaped
	closing  sync.WaitGroup
	endCode  int
	endWhy   string
	exitDesc string

	// stalled: the socket is not being read because hc has stopped taking
	// input and the queue is full. A ping goes unanswered then (keepAlive).
	stalled atomic.Bool
}

func newSession(srv *Server, device string, conn *wsconn.Conn) *session {
	return &session{srv: srv, device: device, conn: conn, ended: make(chan struct{}), exited: make(chan struct{})}
}

// start runs hc. On error nothing is left running.
func (s *session) start(hcPath string) error {
	cmd := exec.Command(hcPath, "connect")
	cmd.Env = os.Environ()
	prepareHC(cmd)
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
	if err := s.tree.started(cmd); err != nil {
		stdin.Close()
		outR.Close()
		cmd.Wait() //nolint:errcheck
		return err
	}
	if w := s.tree.warning(); w != "" {
		s.srv.Log.Warn(w, "device", s.device)
	}
	s.cmd, s.stdin, s.stdout = cmd, stdin, outR
	go s.logStderr(stderr)
	return nil
}

// run moves bytes both ways, first the phone's first message, until the
// session ends, then waits for hc.
func (s *session) run(first []byte) {
	pumpOut := make(chan struct{})
	go s.fromHC(pumpOut)
	go s.toHC(first)
	go s.srv.keepAlive(s.conn.WS.Ping, s.ended, s.conn.Traffic, s.stalled.Load, func() { s.end(wire.CloseNormal, "no pong", false) })
	go func() {
		err := s.cmd.Wait()
		s.exitDesc = describeExit(err)
		close(s.exited)
		// Give the stdout pump a moment to send what hc wrote last. Past
		// that, close the pipe in case a grandchild still holds it, and end
		// the session before waiting for the pump: it may be blocked in a
		// socket write to a phone that stopped reading, which only closing
		// the socket interrupts (the close frame waits behind that write,
		// at most 5 s, then the socket is dropped).
		select {
		case <-pumpOut:
		case <-time.After(time.Second):
			s.stdout.Close()
		}
		s.end(wire.CloseHcExited, "hc exited", true)
		<-pumpOut
	}()
	<-s.ended
	s.stopHC()
	<-s.exited
	s.tree.release()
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

// stopHC closes hc's stdin, then signals its process group if it lingers
// (on Windows: ends its job at KillAfter; see procTree).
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
			s.tree.term(s.cmd)
		case <-kill.C:
			s.tree.kill(s.cmd)
		}
	}
}

// readTransport reads one transport message and decrypts it. A text,
// overlong, undecryptable or empty message is a *handshake.Refusal with
// 4400; any other error is the connection's.
func readTransport(c *wsconn.Conn, recv *noise.CipherState) ([]byte, error) {
	ct, err := c.ReadMessage()
	if errors.Is(err, handshake.ErrNotBinary) {
		return nil, &handshake.Refusal{Code: wire.CloseProtocol, Reason: "text message"}
	}
	if err != nil {
		return nil, err
	}
	if len(ct) > wire.MaxMessage {
		return nil, &handshake.Refusal{Code: wire.CloseProtocol, Reason: "message too long"}
	}
	pt, err := recv.Decrypt(nil, nil, ct)
	if err != nil {
		return nil, &handshake.Refusal{Code: wire.CloseProtocol, Reason: "transport message does not decrypt"}
	}
	if len(pt) == 0 {
		return nil, &handshake.Refusal{Code: wire.CloseProtocol, Reason: "empty message"}
	}
	return pt, nil
}

// inQueue is how many decrypted messages wait for hc's stdin while a write
// to it is blocked. The socket keeps being read meanwhile, so a phone that
// goes away is noticed even when hc has stopped reading; past the queue
// (a phone that sent about a megabyte hc never read), reading waits for hc.
const inQueue = 16

// toHC decrypts what the phone sends and hands it to writeHC, which writes
// the first message, then each one after, to hc's stdin.
func (s *session) toHC(first []byte) {
	in := make(chan []byte, inQueue)
	go s.writeHC(first, in)
	for {
		pt, err := readTransport(s.conn, s.recv)
		var ref *handshake.Refusal
		if errors.As(err, &ref) {
			s.end(ref.Code, ref.Reason, true)
			return
		}
		if err != nil {
			s.end(wire.CloseNormal, "peer closed", false)
			return
		}
		select {
		case in <- pt:
			continue
		default:
		}
		s.stalled.Store(true)
		select {
		case in <- pt:
			s.stalled.Store(false)
		case <-s.ended:
			return
		}
	}
}

// writeHC writes to hc's stdin until hc is gone or the session ends. A
// blocked write ends when stopHC closes stdin, or with hc.
func (s *session) writeHC(pt []byte, in <-chan []byte) {
	for {
		if _, err := s.stdin.Write(pt); err != nil {
			return // hc is gone; the exit watcher ends the session with 4010
		}
		// What the phone sent before it closed still goes to hc first, as
		// it did when the socket was read and hc written in one loop.
		select {
		case pt = <-in:
			continue
		default:
		}
		select {
		case pt = <-in:
		case <-s.ended:
			return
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
