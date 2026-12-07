package relay

// Tails is everything the protocol 2 session needs from the transcript
// reader (the relay v2 spec, section 4.4). The library is internal/tails;
// these interfaces have its shapes, type for type and field for field, so
// the adapter between the two is a struct conversion per call. The session
// knows nothing of paths, roots, epochs or the line index: it asks, and
// turns each Chunk into one message.
//
// The library checks every path against the transcript roots itself. It is
// used by several sessions at once, and a Tail's methods by several
// goroutines of one session (Next in the tail's own goroutine; Pause,
// Resume, Before and Close from the socket's reader).
type Tails interface {
	// Open follows a file. A refusal comes back at once; the first Next
	// answers the open.
	Open(o TailOptions) (Tail, error)
	// ReadRange returns bytes offset..offset+n of a file under the roots,
	// not aligned to lines.
	ReadRange(path string, offset, n int64) (Pager, error)
	// List returns the names in a folder under the roots.
	List(dir string) ([]DirEntry, error)
	// Kind names an error of this library with the wire's kinds:
	// "forbidden", "not_found", "gone", "bad_offset", "too_large", "io",
	// or "closed" when the tail or the library has been closed.
	Kind(err error) string
}

// TailOptions is a tail.open as the library needs it.
type TailOptions struct {
	Path string
	// HasCursor with Epoch and Offset is the phone's cursor.
	HasCursor bool
	Epoch     string
	Offset    int64
	// Window is how many bytes of the newest lines a start-over sends;
	// 0 is the library's default.
	Window int64
	// Partial also reports the unterminated last line when it changes.
	Partial bool
}

// Tail is one followed file.
type Tail interface {
	// Ready fires when Next may have something: after Open and Resume,
	// when the file changes, and when the library closes. It holds at
	// most one signal.
	Ready() <-chan struct{}
	// Next reads the next chunk into buf (len(buf) is the chunk limit).
	// ok is false when there is nothing to send now. The first call after
	// Open always returns a chunk: what follows a cursor that fits (an
	// empty one with EOF when nothing does), or Restart and the newest
	// window. Data aliases buf.
	Next(buf []byte) (chunk Chunk, ok bool, err error)
	// Before returns whole lines ending at byte before of the same file,
	// at least n bytes of them, in file order.
	Before(before, n int64) (Pager, error)
	Pause()
	Resume()
	Close() error
}

// Pager hands out a bounded read piece by piece, so the session can put
// other messages between the pieces. The last chunk has EOF set; after it
// Next returns io.EOF.
type Pager interface {
	Next(buf []byte) (Chunk, error)
}

// Chunk is a piece of a file and what the phone needs to place it.
type Chunk struct {
	// Epoch of the file the bytes come from.
	Epoch string
	// Start and End are Data's byte range in the file, End exclusive.
	Start, End int64
	// Line is the index, from 0, of the line that holds byte Start.
	Line int64
	// Restart: this chunk begins a newest window; what the phone holds of
	// the file is replaced.
	Restart bool
	// Cont: Data ends inside a line that the next chunk continues.
	Cont bool
	// EOF: Data reaches the end of the file's complete lines as it was
	// (for a Pager: the end of what was asked for).
	EOF bool
	// Partial: Data is the unterminated last line. It does not move the
	// cursor, and replaces the partial sent before; empty clears it.
	Partial bool
	// Data aliases the buffer passed in.
	Data []byte
}

// DirEntry is one name in a listed folder.
type DirEntry struct {
	Name string `json:"name"`
	Dir  bool   `json:"dir"`
	Size int64  `json:"size"`
}
