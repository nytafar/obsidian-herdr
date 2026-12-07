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

// pipeChunk is how much of a child's output one message carries: small, so
// one pipe's burst waits behind at most this much of another's.
const pipeChunk = 16 * 1024

// pipeQueue is how many of the phone's messages wait for a child's stdin
// while a write to it is blocked.
const pipeQueue = 64

// pipe is one `hc connect` on a protocol 2 socket: what a session is in
// protocol 1, bytes untouched both ways. Its end closes the pipe, not the
// socket.
type pipe struct {
	s     *session2
	n     int
	child *hcChild
	in    chan []byte // the phone's bytes for hc's stdin
	slot  *slot       // hc's output, one chunk at a time

	gone     chan struct{} // closed when this is no longer the socket's pipe n
	goneOnce sync.Once
	inDone   chan struct{} // the stdin writer has returned
	pumped   chan struct{} // the stdout pump has returned
}

func newPipe(s *session2, n int, child *hcChild) *pipe {
	return &pipe{
		s: s, n: n, child: child,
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

// writeIn writes the phone's bytes to hc's stdin. When the pipe is closed
// it first writes what the phone had sent before that.
func (p *pipe) writeIn() {
	defer p.s.work.Done()
	defer close(p.inDone)
	for {
		select {
		case pt := <-p.in:
			if _, err := p.child.stdin.Write(pt); err != nil {
				return // hc is gone; watch closes the pipe
			}
		case <-p.gone:
			for {
				select {
				case pt := <-p.in:
					if _, err := p.child.stdin.Write(pt); err != nil {
						return
					}
				default:
					return
				}
			}
		}
	}
}

// pump reads hc's stdout a chunk at a time and waits for each chunk to be
// written to the socket before it reads the next: a phone that reads
// slowly slows hc down, and nothing queues here.
func (p *pipe) pump() {
	defer p.s.work.Done()
	defer close(p.pumped)
	buf := make([]byte, 1+pipeChunk)
	buf[0] = wire.PipeType(p.n)
	for {
		n, err := p.child.stdout.Read(buf[1:])
		if n > 0 && !p.s.w.offer(p.slot, buf[:1+n]) {
			return // closed; the buffer may still be in the writer's hands
		}
		if err != nil {
			return
		}
	}
}

// watch closes the pipe with 4010 when hc exits by itself, behind the last
// byte it wrote.
func (p *pipe) watch() {
	defer p.s.work.Done()
	select {
	case <-p.child.exited:
	case <-p.gone:
		return
	}
	select {
	case <-p.pumped:
	case <-p.gone:
		return
	case <-time.After(time.Second):
		// A grandchild may still hold hc's stdout; do not wait for it.
		p.child.stdout.Close()
		<-p.pumped
	}
	p.s.closePipe(p, wire.CloseHcExited, "hc exited", true)
}
