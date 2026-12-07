package relay

import (
	"bufio"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/corecall"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// hcChild is one running `hc connect`: what a protocol 1 session holds
// inline, as a value, for protocol 2's pipes and the relay's own core
// calls. It is started and stopped the same way: a process group (a job on
// Windows), stdin closed first, then SIGTERM after TermAfter and SIGKILL
// after KillAfter.
type hcChild struct {
	srv    *Server
	cmd    *exec.Cmd
	tree   procTree
	stdin  io.WriteCloser
	stdout *os.File

	exited   chan struct{} // closed when hc has been reaped
	exitDesc string        // valid once exited is closed
	stopOnce sync.Once
	stopped  chan struct{} // closed when stop has finished
}

// startChild runs `hc connect`. who names it in the log (a device id). On
// error nothing is left running.
func (s *Server) startChild(hcPath, who string) (*hcChild, error) {
	cmd := exec.Command(hcPath, "connect")
	cmd.Env = os.Environ()
	prepareHC(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		stdin.Close()
		return nil, err
	}
	cmd.Stdout = outW
	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		outR.Close()
		outW.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		outR.Close()
		outW.Close()
		return nil, err
	}
	outW.Close() // hc holds the only write end now
	c := &hcChild{srv: s, cmd: cmd, stdin: stdin, stdout: outR, exited: make(chan struct{}), stopped: make(chan struct{})}
	if err := c.tree.started(cmd); err != nil {
		stdin.Close()
		outR.Close()
		cmd.Wait() //nolint:errcheck
		return nil, err
	}
	if w := c.tree.warning(); w != "" {
		s.Log.Warn(w, "device", who)
	}
	go func() {
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 4096), 64*1024)
		for sc.Scan() {
			line := sc.Text()
			if len(line) > 500 {
				line = line[:500] + "…"
			}
			s.Log.Info("hc stderr", "device", who, "line", line)
		}
	}()
	go func() {
		err := cmd.Wait()
		c.exitDesc = describeExit(err)
		close(c.exited)
	}()
	return c, nil
}

// stop ends hc and returns when it is gone and its pipes are closed. It may
// be called more than once and from several goroutines.
func (c *hcChild) stop() {
	c.stopOnce.Do(func() {
		defer close(c.stopped)
		c.stdin.Close()
		term := time.NewTimer(c.srv.TermAfter)
		defer term.Stop()
		kill := time.NewTimer(c.srv.KillAfter)
		defer kill.Stop()
		for waiting := true; waiting; {
			select {
			case <-c.exited:
				waiting = false
			case <-term.C:
				c.tree.term(c.cmd)
			case <-kill.C:
				c.tree.kill(c.cmd)
			}
		}
		c.tree.release()
		c.stdout.Close()
	})
	<-c.stopped
}

// startCore is the relay's own plain-mode `hc connect`, for corecall.
func (s *Server) startCore() (*corecall.Proc, error) {
	hcPath, err := s.FindHC()
	if err != nil {
		return nil, err
	}
	c, err := s.startChild(hcPath, "relay")
	if err != nil {
		return nil, err
	}
	return &corecall.Proc{In: c.stdin, Out: c.stdout, Stop: c.stop}, nil
}

// pipeChunk is how much of an end's output one message carries: small, so
// one pipe's burst waits behind at most this much of another's.
const pipeChunk = 16 * 1024

// pipeQueue is how many of the phone's messages wait for an end's input
// while a write to it is blocked.
const pipeQueue = 64

// pipeEnd is what a pipe carries bytes to and from: an `hc connect` child
// (pipe.open) or a managed Codex App Server's socket (codex.open, codex.go).
// The bytes are untouched either way.
type pipeEnd interface {
	io.Writer // the phone's bytes
	io.Reader // the bytes for the phone
	// exited is closed when the far end has gone by itself.
	exited() <-chan struct{}
	// cut ends a read the far end does not end by itself (a grandchild
	// that holds hc's stdout).
	cut()
	// stop ends it and returns when it is gone. More than once is fine.
	stop()
	// code is the close code of a pipe whose end went by itself or
	// stopped taking input, and the end's name for a reason.
	code() (int, string)
	// exitWhy is the reason of a pipe whose end went by itself.
	exitWhy() string
	// desc is how it ended, for the log.
	desc() string
}

// hcEnd is an `hc connect` child as a pipe's end.
type hcEnd struct{ c *hcChild }

func (e hcEnd) Write(b []byte) (int, error) { return e.c.stdin.Write(b) }
func (e hcEnd) Read(b []byte) (int, error)  { return e.c.stdout.Read(b) }
func (e hcEnd) exited() <-chan struct{}     { return e.c.exited }
func (e hcEnd) cut()                        { e.c.stdout.Close() }
func (e hcEnd) stop()                       { e.c.stop() }
func (e hcEnd) code() (int, string)         { return wire.CloseHcExited, "hc" }
func (e hcEnd) exitWhy() string             { return "hc exited" }
func (e hcEnd) desc() string                { return e.c.exitDesc }

// pipe is one end on a protocol 2 socket: what a session is in protocol 1,
// bytes untouched both ways. Its end closes the pipe, not the socket.
type pipe struct {
	s    *session2
	n    int
	end  pipeEnd
	in   chan []byte // the phone's bytes for the end
	slot *slot       // the end's output, one chunk at a time

	gone     chan struct{} // closed when this is no longer the socket's pipe n
	goneOnce sync.Once
	inDone   chan struct{} // the input writer has returned
	pumped   chan struct{} // the output pump has returned
}

func newPipe(s *session2, n int, end pipeEnd) *pipe {
	return &pipe{
		s: s, n: n, end: end,
		in:   make(chan []byte, pipeQueue),
		slot: newSlot(classPipe),
		gone: make(chan struct{}), inDone: make(chan struct{}), pumped: make(chan struct{}),
	}
}

func (p *pipe) shut() { p.goneOnce.Do(func() { close(p.gone) }) }

// start runs the pipe's three goroutines.
func (p *pipe) start() {
	p.s.work.Add(3)
	go p.writeIn()
	go p.pump()
	go p.watch()
}

// writeIn writes the phone's bytes to the end. When the pipe is closed it
// first writes what the phone had sent before that.
func (p *pipe) writeIn() {
	defer p.s.work.Done()
	defer close(p.inDone)
	for {
		select {
		case pt := <-p.in:
			if _, err := p.end.Write(pt); err != nil {
				return // the end is gone; watch closes the pipe
			}
		case <-p.gone:
			for {
				select {
				case pt := <-p.in:
					if _, err := p.end.Write(pt); err != nil {
						return
					}
				default:
					return
				}
			}
		}
	}
}

// pump reads the end's output a chunk at a time and waits for each chunk
// to be written to the socket before it reads the next: a phone that reads
// slowly slows the end down, and nothing queues here.
func (p *pipe) pump() {
	defer p.s.work.Done()
	defer close(p.pumped)
	buf := make([]byte, 1+pipeChunk)
	buf[0] = wire.PipeType(p.n)
	for {
		n, err := p.end.Read(buf[1:])
		if n > 0 && !p.s.w.offer(p.slot, buf[:1+n]) {
			return // closed; the buffer may still be in the writer's hands
		}
		if err != nil {
			return
		}
	}
}

// watch closes the pipe when its end goes by itself (4010 for hc, 4012 for
// an App Server), behind the last byte it wrote.
func (p *pipe) watch() {
	defer p.s.work.Done()
	select {
	case <-p.end.exited():
	case <-p.gone:
		return
	}
	select {
	case <-p.pumped:
	case <-p.gone:
		return
	case <-time.After(time.Second):
		// A grandchild may still hold hc's stdout; do not wait for it.
		p.end.cut()
		<-p.pumped
	}
	code, _ := p.end.code()
	p.s.closePipe(p, code, p.end.exitWhy(), true)
}
