// Package tails reads agent transcripts for the relay's protocol 2: it
// follows append-only JSONL files by byte offset, pages back through their
// history and reads byte ranges and folders, all confined to the transcript
// roots. It knows nothing of sockets, sessions or the wire; the session maps
// a Chunk onto tail.data, tail.before.data or file.data and an error onto its
// kind with Kind.
//
// # Using it
//
//	s, err := tails.New(tails.Config{Roots: tails.DefaultRoots(home, os.Getenv)})
//	defer s.Close()
//
//	t, err := s.Open(tails.OpenOptions{Path: p, HasCursor: true, Epoch: ep, Offset: off, Window: w})
//	// err: ErrForbidden or ErrNotFound -> tail.error
//	buf := make([]byte, 32<<10) // limits.chunk
//	for range t.Ready() {        // after Open, Resume, every change; ends on Close
//		for {
//			c, ok, err := t.Next(buf) // c.Data aliases buf
//			if err != nil || !ok {
//				break
//			}
//			// send tail.data {epoch, start, end, line, restart, cont, eof, partial}
//		}
//	}
//	t.Pause(); t.Resume(); t.Close()
//
//	pg, err := t.Before(before, bytes)  // tail.before: ErrGone, ErrBadOffset
//	pg, err := s.ReadRange(p, off, n)   // file.read: ErrTooLarge
//	for { c, err := pg.Next(buf); if err == io.EOF { break } ... } // ErrGone mid-way
//	entries, err := s.List(dir)         // file.list
//
// The first Next after Open always returns a chunk: what follows a cursor
// that fits (possibly empty, with EOF), or Restart and the newest window.
// Next is a pull: the tail keeps only the offset it has sent up to, and reads
// at most one buffer from there per call, so a slow phone slows the reading
// and nothing queues. Ready holds one signal and the watcher never blocks on
// it. Tail.Close and Service.Close close Ready, which ends the loop above; a
// select on Ready sees it fire at once from then on, and Next says ErrClosed.
//
// # Cursors and epochs
//
// A cursor is (epoch, offset). The epoch is base64url of SHA-256 of the
// file's first line with its newline (of its first 4096 bytes when longer),
// 22 characters; a file with no complete first line, shorter than 4096
// bytes, has the empty epoch, which no cursor fits. A cursor fits when its
// epoch is the file's, its offset is a line start within the complete lines,
// and it lies at most a window before their end. Otherwise the answer is
// Restart: the window's worth of newest lines, started at the line that
// holds byte end-window, so a line longer than the window comes whole.
//
// Every read opens the file again through the path check, reads the epoch
// from that handle, reads the bytes, and then looks at the handle once more:
// a file that shrank below what was read, or whose first line changed, is
// read again instead of served. A tail whose file was truncated, replaced or
// rotated answers with Restart; a page or range read answers ErrGone. A file
// replaced by one with the same first line, in which the offset is still a
// line start, is continued: the epoch is the spec's whole notion of
// identity.
//
// Only complete lines (ending in "\n"; "\r\n" is kept as bytes) are sent as
// lines. With OpenOptions.Partial the unterminated last line comes as a
// Partial chunk (its first PartialMax bytes) when it changes, and an empty
// one clears it.
//
// # The path check
//
// A path a phone names is served only when all of this holds (see open):
// absolute, clean, valid UTF-8 without control characters, under a root by
// its components, naming a ".jsonl" file (List: a folder); opened through
// os.Root, which follows symlinks only while they stay inside the root and
// does so without a check-then-use window; the opened handle is a regular
// file (List: a folder), opened without blocking on a FIFO; and the path the
// system gives for the handle (/proc/self/fd on Linux, F_GETPATH on macOS,
// GetFinalPathNameByHandle on Windows) lies under the root's own and ends in
// ".jsonl". When the system gives no path the file is refused, and a platform
// with no way to ask refuses every file. Windows forms are refused before any
// file is touched: UNC and device paths, drive-relative and rooted paths, alternate
// data streams, wildcards, components ending in a dot or space, and reserved
// device names. Absolute symlinks are refused even when they point inside a
// root (os.Root's rule). A hard link is not a path, and nothing on the way to
// it shows where its other names are, so a regular file is served only while
// it has exactly one name: a file with more than one link is refused at every
// open, on Unix and on Windows. Anything else is ErrForbidden; a missing file
// is ErrNotFound.
//
// # Memory and cost
//
// Each file has an index of 16 bytes per 16 KiB block (newlines before the
// block and the last line start at or before it), built in one scan on first
// use and extended as the file grows; any line start or line number is then
// one read of at most 16 KiB. Indexes of files no tail follows are kept for
// the 64 most recent. The watcher stats each followed path every 50 ms,
// through os.Root on its root so a symlink out of the root is not followed,
// never under the service's lock, and sleeps while nothing is followed.
//
// The package keeps its own limits, whatever the session does: at most
// Config.MaxTails tails are open (Open answers ErrLimit, kind "limit"), and at
// most Config.MaxConcurrent file operations run at once while the rest wait
// their turn; a tail's wait ends when it is closed. A file over
// Config.MaxFileSize (1 GiB) is not scanned: its tail and pages answer
// ErrTooLarge. All indexes together, followed and idle, stay within
// Config.MaxIndexBytes (32 MiB): idle ones are dropped to make room, and an
// index that finds none answers ErrLimit. A scan looks between reads (every
// 256 KiB) for its tail's or the service's Close and stops there, keeping
// what it scanned, so Close never waits for a whole file.
package tails
