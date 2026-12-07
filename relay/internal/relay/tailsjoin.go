package relay

import "github.com/nytafar/obsidian-herdr/relay/internal/tails"

// ServeTails puts the transcript reader behind the session's Tails
// interface. The two have the same shapes, so every call is a conversion.
func ServeTails(s *tails.Service) Tails { return tailsService{s} }

type tailsService struct{ s *tails.Service }

func (a tailsService) Open(o TailOptions) (Tail, error) {
	t, err := a.s.Open(tails.OpenOptions(o))
	if err != nil {
		return nil, err
	}
	return libTail{t}, nil
}

func (a tailsService) ReadRange(path string, offset, n int64) (Pager, error) {
	p, err := a.s.ReadRange(path, offset, n)
	if err != nil {
		return nil, err
	}
	return libPager{p}, nil
}

func (a tailsService) List(dir string) ([]DirEntry, error) {
	entries, err := a.s.List(dir)
	if err != nil {
		return nil, err
	}
	out := make([]DirEntry, len(entries))
	for i, e := range entries {
		out[i] = DirEntry(e)
	}
	return out, nil
}

func (tailsService) Kind(err error) string { return tails.Kind(err) }

type libTail struct{ t *tails.Tail }

func (a libTail) Ready() <-chan struct{} { return a.t.Ready() }
func (a libTail) Pause()                 { a.t.Pause() }
func (a libTail) Resume()                { a.t.Resume() }
func (a libTail) Close() error           { return a.t.Close() }

func (a libTail) Next(buf []byte) (Chunk, bool, error) {
	c, ok, err := a.t.Next(buf)
	return Chunk(c), ok, err
}

func (a libTail) Before(before, n int64) (Pager, error) {
	p, err := a.t.Before(before, n)
	if err != nil {
		return nil, err
	}
	return libPager{p}, nil
}

type libPager struct{ p *tails.Pager }

func (a libPager) Next(buf []byte) (Chunk, error) {
	c, err := a.p.Next(buf)
	return Chunk(c), err
}
