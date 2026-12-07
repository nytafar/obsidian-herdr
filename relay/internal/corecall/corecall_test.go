package corecall

import (
	"bufio"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeCore answers plain-mode lines with answer(request).
type fakeCore struct {
	starts atomic.Int32
	stops  atomic.Int32
	answer func(req map[string]any) string // "" answers nothing
	mu     sync.Mutex
	seen   []string
}

func (f *fakeCore) start() (*Proc, error) {
	f.starts.Add(1)
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	go func() {
		sc := bufio.NewScanner(inR)
		for sc.Scan() {
			f.mu.Lock()
			f.seen = append(f.seen, sc.Text())
			f.mu.Unlock()
			var req map[string]any
			json.Unmarshal(sc.Bytes(), &req) //nolint:errcheck
			if a := f.answer(req); a != "" {
				io.WriteString(outW, a+"\n") //nolint:errcheck
			}
		}
		outW.Close()
	}()
	return &Proc{In: inW, Out: outR, Stop: func() {
		f.stops.Add(1)
		inW.Close()
		outW.Close()
	}}, nil
}

func echoID(result string) func(map[string]any) string {
	return func(req map[string]any) string {
		id, _ := json.Marshal(req["id"])
		return `{"id":` + string(id) + `,"jsonrpc":"2.0","result":` + result + `}`
	}
}

func TestCallReturnsTheResultVerbatim(t *testing.T) {
	f := &fakeCore{answer: echoID(`{"terminals":[{"address":"t1"}],  "machines":[]}`)}
	c := &Caller{Start: f.start}
	defer c.Close()
	res, cerr := c.Call("terminal.list", json.RawMessage(`{"all":true}`))
	if cerr != nil || string(res) != `{"terminals":[{"address":"t1"}],  "machines":[]}` {
		t.Fatalf("%v %s", cerr, res)
	}
	if _, cerr := c.Call("doc.get", nil); cerr != nil {
		t.Fatal(cerr)
	}
	if f.starts.Load() != 1 {
		t.Fatalf("%d processes for two calls", f.starts.Load())
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.seen[0] != `{"jsonrpc":"2.0","id":1,"method":"terminal.list","params":{"all":true}}` || !strings.Contains(f.seen[1], `"params":{}`) {
		t.Fatalf("lines sent: %q", f.seen)
	}
}

func TestOnlyTheReadOnlyMethodsRun(t *testing.T) {
	f := &fakeCore{answer: echoID(`1`)}
	c := &Caller{Start: f.start}
	defer c.Close()
	for _, m := range []string{"terminal.run", "terminal.send", "machine.exec", "file.read", "hello", "events.subscribe", ""} {
		if _, cerr := c.Call(m, nil); cerr == nil || cerr.Kind != KindNotEarly {
			t.Fatalf("%q: %v", m, cerr)
		}
	}
	if f.starts.Load() != 0 {
		t.Fatal("a refused method started hc")
	}
}

func TestParamsMustBeOneObject(t *testing.T) {
	f := &fakeCore{answer: echoID(`1`)}
	c := &Caller{Start: f.start}
	defer c.Close()
	for _, p := range []string{`[1]`, `"x"`, `{"a":1}{"b":2}`, `{`, `{"a":"` + strings.Repeat("x", MaxParams) + `"}`} {
		if _, cerr := c.Call("doc.get", json.RawMessage(p)); cerr == nil || cerr.Kind != KindBadParams {
			t.Fatalf("%.20q: %v", p, cerr)
		}
	}
	// Newlines between tokens are legal JSON and must not make a second line.
	if _, cerr := c.Call("doc.get", json.RawMessage("{\n\"name\":\n\"herdr-app\"\n}")); cerr != nil {
		t.Fatal(cerr)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.seen) != 1 || !strings.Contains(f.seen[0], `"params":{"name":"herdr-app"}`) {
		t.Fatalf("lines sent: %q", f.seen)
	}
}

func TestCoreErrorComesBackWithItsCode(t *testing.T) {
	f := &fakeCore{answer: func(req map[string]any) string {
		id, _ := json.Marshal(req["id"])
		return `{"id":` + string(id) + `,"jsonrpc":"2.0","error":{"code":-32000,"message":"not_found"}}`
	}}
	c := &Caller{Start: f.start}
	defer c.Close()
	_, cerr := c.Call("doc.get", nil)
	if cerr == nil || cerr.Kind != KindCore || cerr.Code != -32000 || cerr.Message != "not_found" {
		t.Fatalf("%v", cerr)
	}
}

func TestSilentCoreTimesOutAndIsRestarted(t *testing.T) {
	silent := atomic.Bool{}
	silent.Store(true)
	f := &fakeCore{}
	f.answer = func(req map[string]any) string {
		if silent.Load() {
			return ""
		}
		return echoID(`"ok"`)(req)
	}
	c := &Caller{Start: f.start, Timeout: 50 * time.Millisecond}
	defer c.Close()
	if _, cerr := c.Call("server.status", nil); cerr == nil || cerr.Kind != KindTimeout {
		t.Fatalf("%v", cerr)
	}
	silent.Store(false)
	if res, cerr := c.Call("server.status", nil); cerr != nil || string(res) != `"ok"` {
		t.Fatalf("%v %s", cerr, res)
	}
	if f.starts.Load() != 2 {
		t.Fatalf("%d starts", f.starts.Load())
	}
}

func TestStrayLinesAreSkipped(t *testing.T) {
	f := &fakeCore{answer: func(req map[string]any) string {
		return "not json\n" + `{"jsonrpc":"2.0","method":"event","params":{}}` + "\n" + `{"id":99,"result":1}` + "\n" + echoID(`2`)(req)
	}}
	c := &Caller{Start: f.start}
	defer c.Close()
	if res, cerr := c.Call("server.status", nil); cerr != nil || string(res) != `2` {
		t.Fatalf("%v %s", cerr, res)
	}
}

func TestExitedCoreIsStartedAgain(t *testing.T) {
	f := &fakeCore{answer: echoID(`1`)}
	var first *Proc
	c := &Caller{Start: func() (*Proc, error) {
		p, err := f.start()
		if first == nil {
			first = p
		}
		return p, err
	}}
	defer c.Close()
	if _, cerr := c.Call("server.status", nil); cerr != nil {
		t.Fatal(cerr)
	}
	first.Stop() // hc dies between calls
	if _, cerr := c.Call("server.status", nil); cerr != nil {
		t.Fatalf("the call that met the dead process: %v", cerr)
	}
	if f.starts.Load() != 2 {
		t.Fatalf("%d starts", f.starts.Load())
	}
}

func TestCallsRunOneAtATime(t *testing.T) {
	var in, most atomic.Int32
	f := &fakeCore{}
	f.answer = func(req map[string]any) string {
		if n := in.Add(1); n > most.Load() {
			most.Store(n)
		}
		time.Sleep(5 * time.Millisecond)
		in.Add(-1)
		return echoID(`1`)(req)
	}
	c := &Caller{Start: f.start}
	defer c.Close()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, cerr := c.Call("server.status", nil); cerr != nil {
				t.Error(cerr)
			}
		}()
	}
	wg.Wait()
	if most.Load() != 1 || f.starts.Load() != 1 {
		t.Fatalf("%d at once, %d processes", most.Load(), f.starts.Load())
	}
}

func TestCloseStopsTheProcessAndRefusesCalls(t *testing.T) {
	f := &fakeCore{answer: echoID(`1`)}
	c := &Caller{Start: f.start}
	c.Call("server.status", nil) //nolint:errcheck
	c.Close()
	if f.stops.Load() != 1 {
		t.Fatalf("%d stops", f.stops.Load())
	}
	if _, cerr := c.Call("server.status", nil); cerr == nil || cerr.Kind != KindUnavailable {
		t.Fatalf("%v", cerr)
	}
}
