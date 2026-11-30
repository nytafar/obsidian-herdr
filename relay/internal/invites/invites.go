// Package invites holds pairing invites, in the running daemon's memory only.
//
// An invite is 32 random bytes, lives ten minutes, and is spent by one
// successful pairing or by five failed confirmations. A spent or expired
// invite is never live again. Restarting the daemon drops every invite.
package invites

import (
	"crypto/rand"
	"errors"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// TTL is how long an invite lives.
const TTL = 10 * time.Minute

// MaxFailures is how many failed confirmations spend an invite.
const MaxFailures = 5

// MaxLive caps the live invites, so a stuck desktop cannot fill memory.
const MaxLive = 16

// ErrTooMany: MaxLive invites are already live.
var ErrTooMany = errors.New("too many live invites")

// Invite is what the CLI gets back: the secret goes into the pairing link.
type Invite struct {
	ID        string
	Secret    []byte
	Name      string
	ExpiresAt time.Time
}

// Outcome ends a wait: a device that paired, or nil when the invite expired
// or was spent without a device being stored.
type Outcome struct {
	Device *devices.Device
}

type entry struct {
	Invite
	spent    bool
	failures int
	done     chan Outcome // buffered 1, sent once
	finished bool
}

// Book is the set of invites.
type Book struct {
	mu  sync.Mutex
	m   map[string]*entry
	Now func() time.Time
	TTL time.Duration
}

// NewBook returns an empty book.
func NewBook() *Book {
	return &Book{m: map[string]*entry{}, Now: time.Now, TTL: TTL}
}

// ValidName reports whether a device name is acceptable: 1 to 64
// characters, valid UTF-8, no control characters.
func ValidName(name string) bool {
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > 64 {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// live reports whether e can still be used. Caller holds b.mu.
func (b *Book) live(e *entry) bool {
	return !e.spent && b.Now().Before(e.ExpiresAt)
}

// gc drops invites that are no longer live. Caller holds b.mu.
func (b *Book) gc() {
	for id, e := range b.m {
		if e.spent && !e.finished {
			continue // a pairing holds it between Spend and Finish
		}
		if !b.live(e) {
			b.finish(e, Outcome{})
			delete(b.m, id)
		}
	}
}

// finish sends the outcome to the waiter once. Caller holds b.mu.
func (b *Book) finish(e *entry, o Outcome) {
	if !e.finished {
		e.finished = true
		e.done <- o
	}
}

// Create makes an invite for a device name. The returned channel receives
// one Outcome when a device pairs with it or it is spent; expiry is the
// waiter's own timer (Invite.ExpiresAt).
func (b *Book) Create(name string) (Invite, <-chan Outcome, error) {
	if !ValidName(name) {
		return Invite{}, nil, errors.New("device name must be 1 to 64 characters with no control characters")
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.gc()
	if len(b.m) >= MaxLive {
		return Invite{}, nil, ErrTooMany
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return Invite{}, nil, err
	}
	inv := Invite{ID: wire.InviteID(secret), Secret: secret, Name: name, ExpiresAt: b.Now().Add(b.TTL)}
	e := &entry{Invite: inv, done: make(chan Outcome, 1)}
	b.m[inv.ID] = e
	out := inv
	out.Secret = append([]byte(nil), secret...)
	return out, e.done, nil
}

// Live returns a copy of the invite with this id if it is live.
func (b *Book) Live(id string) (Invite, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, ok := b.m[id]
	if !ok || !b.live(e) {
		return Invite{}, false
	}
	inv := e.Invite
	inv.Secret = append([]byte(nil), e.Secret...)
	return inv, true
}

// Fail counts one failed confirmation; the fifth spends the invite.
func (b *Book) Fail(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, ok := b.m[id]
	if !ok || e.spent {
		return
	}
	e.failures++
	if e.failures >= MaxFailures {
		e.spent = true
		b.finish(e, Outcome{})
	}
}

// Spend claims a live invite for one pairing. It returns false if the
// invite is unknown, expired or already spent; exactly one caller wins.
// The winner must call Finish.
func (b *Book) Spend(id string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, ok := b.m[id]
	if !ok || !b.live(e) {
		return false
	}
	e.spent = true
	return true
}

// Cancel spends an invite nobody waits for any more (the desktop's Cancel,
// or the CLI hanging up), so a link that was shown cannot pair afterwards.
// An invite a pairing has already claimed is left to finish.
func (b *Book) Cancel(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, ok := b.m[id]
	if !ok || e.spent {
		return
	}
	e.spent = true
	b.finish(e, Outcome{})
}

// Finish reports the pairing's result to the waiter: the stored device, or
// nil when storing it failed.
func (b *Book) Finish(id string, dev *devices.Device) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if e, ok := b.m[id]; ok {
		b.finish(e, Outcome{Device: dev})
	}
}
