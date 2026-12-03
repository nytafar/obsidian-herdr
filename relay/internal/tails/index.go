package tails

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"sync"
)

// epochPrefix is how much of a first line the epoch hashes at most.
const epochPrefix = 4096

// epochOf reads the file's epoch: base64url (no padding) of SHA-256 of the
// first line including its newline, or of the first 4096 bytes when the line
// is longer, cut to 22 characters. A file shorter than 4096 bytes with no
// newline has the empty epoch.
//
// The first 4096 bytes of a line longer than that cannot change in an
// append-only file, so they name the file even before the line is complete.
func epochOf(r io.ReaderAt, size int64) (string, error) {
	n := min(size, epochPrefix)
	if n == 0 {
		return "", nil
	}
	buf := make([]byte, n)
	got, err := r.ReadAt(buf, 0)
	if int64(got) < n {
		if err == nil || err == io.EOF {
			err = errShort
		}
		return "", err
	}
	if i := bytes.IndexByte(buf, '\n'); i >= 0 {
		buf = buf[:i+1]
	} else if n < epochPrefix {
		return "", nil
	}
	sum := sha256.Sum256(buf)
	return base64.RawURLEncoding.EncodeToString(sum[:])[:22], nil
}

// errShort: the file held fewer bytes than its size said; it shrank under the
// read. Callers look again.
var errShort = fmt.Errorf("tails: file shrank during read")

// blockSize is the index's granularity. A lookup reads at most one block.
const blockSize = 16 << 10

// index finds line starts and line numbers in one file.
//
// The spec asks for the offset of every line start (8 bytes per line). That
// is unbounded for a file of short lines (a 50 MB file of blank lines would
// take 400 MB), so this keeps, for every 16 KiB block boundary, the number of
// newlines before it and the last line start at or before it: 16 bytes per
// 16 KiB, a thousandth of the file, whatever its lines. A lookup is one read
// of at most one block from that boundary, which is the "one seek" the spec
// wants.
type index struct {
	// marks[k] describes the boundary (k+1)*blockSize.
	marks    []mark
	scanned  int64 // bytes scanned from the start
	lines    int64 // newlines in [0, scanned)
	complete int64 // the offset after the last newline in [0, scanned)
}

type mark struct {
	lines int64 // newlines before the boundary
	start int64 // the last line start at or before the boundary
}

// scanBufSize is the read size of a scan: large reads, few calls.
const scanBufSize = 256 << 10

var scanBufs = sync.Pool{New: func() any { b := make([]byte, scanBufSize); return &b }}

// markSize is what one mark takes in memory.
const markSize = 16

// scanHooks let the service stop a scan and account for an index's memory.
type scanHooks struct {
	// stop is asked before every read; an error ends the scan with what was
	// scanned kept. nil: never.
	stop func() error
	// grow is asked before the marks grow to hold bytes in all; an error
	// ends the scan before it reads. nil: always allowed.
	grow func(bytes int64) error
}

// betweenReads runs before every read of a scan; tests slow scans with it.
var betweenReads = func() {}

// extend scans [scanned, size). It reads with r and never past size.
func (ix *index) extend(r io.ReaderAt, size int64) error {
	return ix.scan(r, size, scanHooks{})
}

// scan is extend with hooks. The marks are grown once, to what size needs
// (a quarter more when they grow again, for a file that keeps growing),
// before anything is read, so what the index will take is known up front.
// Stopped, the index stays consistent and the next scan carries on.
func (ix *index) scan(r io.ReaderAt, size int64, h scanHooks) error {
	if size <= ix.scanned {
		return nil
	}
	if need := int(size / blockSize); need > cap(ix.marks) {
		c := max(need, cap(ix.marks)+cap(ix.marks)/4)
		if h.grow != nil {
			if err := h.grow(int64(c) * markSize); err != nil {
				return err
			}
		}
		m := make([]mark, len(ix.marks), c)
		copy(m, ix.marks)
		ix.marks = m
	}
	bp := scanBufs.Get().(*[]byte)
	defer scanBufs.Put(bp)
	buf := *bp
	for ix.scanned < size {
		betweenReads()
		if h.stop != nil {
			if err := h.stop(); err != nil {
				return err
			}
		}
		n := min(int64(len(buf)), size-ix.scanned)
		got, err := r.ReadAt(buf[:n], ix.scanned)
		if int64(got) < n {
			if err == nil || err == io.EOF {
				err = errShort
			}
			return err
		}
		ix.feed(buf[:n])
	}
	return nil
}

// feed takes the bytes that follow scanned, cutting them at block boundaries.
func (ix *index) feed(b []byte) {
	for len(b) > 0 {
		next := (ix.scanned/blockSize + 1) * blockSize
		seg := b[:min(int64(len(b)), next-ix.scanned)]
		if c := bytes.Count(seg, nl); c > 0 {
			ix.lines += int64(c)
			ix.complete = ix.scanned + int64(bytes.LastIndexByte(seg, '\n')) + 1
		}
		ix.scanned += int64(len(seg))
		b = b[len(seg):]
		if ix.scanned == next {
			ix.marks = append(ix.marks, mark{lines: ix.lines, start: ix.complete})
		}
	}
}

var nl = []byte{'\n'}

// locate returns the start of the line that holds byte x (x itself when it
// is a line start) and that line's number. x must be at most scanned.
func (ix *index) locate(r io.ReaderAt, x int64) (start, line int64, err error) {
	if x < 0 || x > ix.scanned {
		return 0, 0, fmt.Errorf("tails: locate %d outside %d", x, ix.scanned)
	}
	k := x / blockSize
	base := k * blockSize
	m := mark{}
	if k > 0 {
		m = ix.marks[k-1]
	}
	if x == base {
		return m.start, m.lines, nil
	}
	bp := scanBufs.Get().(*[]byte)
	defer scanBufs.Put(bp)
	seg := (*bp)[:x-base]
	got, err := r.ReadAt(seg, base)
	if got < len(seg) {
		if err == nil || err == io.EOF {
			err = errShort
		}
		return 0, 0, err
	}
	c := bytes.Count(seg, nl)
	if c == 0 {
		return m.start, m.lines, nil
	}
	return base + int64(bytes.LastIndexByte(seg, '\n')) + 1, m.lines + int64(c), nil
}

// isLineStart reports whether x is the start of a line within the complete
// lines (or the end of them).
func (ix *index) isLineStart(r io.ReaderAt, x int64) (bool, error) {
	if x < 0 || x > ix.complete {
		return false, nil
	}
	start, _, err := ix.locate(r, x)
	return start == x, err
}

// memory is the index's size in bytes, roughly.
func (ix *index) memory() int64 { return int64(cap(ix.marks)) * markSize }
