// Package devices keeps the list of paired devices in devices.json.
//
// Every operation takes a file lock, reads the file from disk, and (for
// changes) writes it back atomically. Nothing is cached, so a revoke written
// by any process is seen by the next handshake. A file that cannot be read or
// parsed refuses every device: the store fails closed.
package devices

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"syscall"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

// FileName is the device list's name in the config directory.
const FileName = "devices.json"

const lockName = "devices.lock"

var (
	// ErrUnknown: no device has this key or id.
	ErrUnknown = errors.New("unknown device")
	// ErrRevoked: the device exists and is revoked.
	ErrRevoked = errors.New("device revoked")
)

// Device is one paired device, as stored and as printed by the CLI.
type Device struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	PublicKey string     `json:"public_key"`
	PairedAt  time.Time  `json:"paired_at"`
	LastSeen  *time.Time `json:"last_seen"`
	RevokedAt *time.Time `json:"revoked_at"`
}

// Revoked reports whether the device is revoked.
func (d Device) Revoked() bool { return d.RevokedAt != nil }

type file struct {
	Version int      `json:"version"`
	Devices []Device `json:"devices"`
}

var idPattern = regexp.MustCompile(`^d_[0-9a-f]{12}$`)

// Store is the device list in one directory.
type Store struct {
	dir string
	mu  sync.Mutex // serialises this process; the flock serialises processes
	Now func() time.Time
}

// Open returns the store for dir. The file need not exist yet.
func Open(dir string) *Store {
	return &Store{dir: dir, Now: time.Now}
}

func (s *Store) now() time.Time { return s.Now().UTC().Truncate(time.Second) }

// NewID makes a device id: "d_" and 12 lowercase hex characters.
func NewID() string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err) // crypto/rand does not fail on supported platforms
	}
	return "d_" + hex.EncodeToString(b[:])
}

// with runs fn under the process mutex and an flock on the lock file, with
// the list freshly read from disk. If fn returns write=true, the list is
// written back before the lock is released.
func (s *Store) with(fn func(f *file) (write bool, err error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	lf, err := os.OpenFile(filepath.Join(s.dir, lockName), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	defer lf.Close()
	if err := syscall.Flock(int(lf.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(int(lf.Fd()), syscall.LOCK_UN) //nolint:errcheck

	f, err := s.read()
	if err != nil {
		return err
	}
	write, err := fn(f)
	if err != nil {
		return err
	}
	if write {
		return s.write(f)
	}
	return nil
}

func (s *Store) read() (*file, error) {
	data, err := os.ReadFile(filepath.Join(s.dir, FileName))
	if errors.Is(err, os.ErrNotExist) {
		return &file{Version: 1}, nil
	}
	if err != nil {
		return nil, err
	}
	var f file
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&f); err != nil {
		return nil, fmt.Errorf("%s: %w", FileName, err)
	}
	seenID := map[string]bool{}
	seenKey := map[string]bool{}
	for _, d := range f.Devices {
		if !idPattern.MatchString(d.ID) {
			return nil, fmt.Errorf("%s: bad device id %q", FileName, d.ID)
		}
		if _, err := wire.DecodeKey(d.PublicKey); err != nil {
			return nil, fmt.Errorf("%s: device %s: bad public key", FileName, d.ID)
		}
		if seenID[d.ID] || seenKey[d.PublicKey] {
			return nil, fmt.Errorf("%s: device %s listed twice", FileName, d.ID)
		}
		seenID[d.ID] = true
		seenKey[d.PublicKey] = true
	}
	return &f, nil
}

func (s *Store) write(f *file) error {
	f.Version = 1
	if f.Devices == nil {
		f.Devices = []Device{}
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(s.dir, ".devices-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // no-op after the rename
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), filepath.Join(s.dir, FileName))
}

func findKey(f *file, pub []byte) int {
	enc := wire.EncodeKey(pub)
	for i, d := range f.Devices {
		if d.PublicKey == enc {
			return i
		}
	}
	return -1
}

func findID(f *file, id string) int {
	for i, d := range f.Devices {
		if d.ID == id {
			return i
		}
	}
	return -1
}

// List returns every device, revoked ones included.
func (s *Store) List() ([]Device, error) {
	var out []Device
	err := s.with(func(f *file) (bool, error) {
		out = append([]Device{}, f.Devices...)
		return false, nil
	})
	return out, err
}

// Authorize returns the device with this public key if it may open a
// session: ErrUnknown if no device has it, ErrRevoked if it is revoked, or
// the store's own error if the list cannot be read.
func (s *Store) Authorize(pub []byte) (Device, error) {
	var dev Device
	err := s.with(func(f *file) (bool, error) {
		i := findKey(f, pub)
		if i < 0 {
			return false, ErrUnknown
		}
		if f.Devices[i].Revoked() {
			return false, ErrRevoked
		}
		dev = f.Devices[i]
		return false, nil
	})
	return dev, err
}

// Get returns the device with this id, or ErrUnknown.
func (s *Store) Get(id string) (Device, error) {
	var dev Device
	err := s.with(func(f *file) (bool, error) {
		i := findID(f, id)
		if i < 0 {
			return false, ErrUnknown
		}
		dev = f.Devices[i]
		return false, nil
	})
	return dev, err
}

// ProposeID returns the id a pairing key will get: the existing device's id
// when the key is already paired and not revoked, a fresh unused id when the
// key is new, or ErrRevoked.
func (s *Store) ProposeID(pub []byte) (string, error) {
	var id string
	err := s.with(func(f *file) (bool, error) {
		if i := findKey(f, pub); i >= 0 {
			if f.Devices[i].Revoked() {
				return false, ErrRevoked
			}
			id = f.Devices[i].ID
			return false, nil
		}
		id = freshID(f)
		return false, nil
	})
	return id, err
}

func freshID(f *file) string {
	for {
		id := NewID()
		if findID(f, id) < 0 {
			return id
		}
	}
}

// Pair stores a device for this key. A key that is already paired and not
// revoked keeps its id and takes the new name. A revoked key is refused with
// ErrRevoked. A new key gets proposedID, or a fresh id if that is taken.
func (s *Store) Pair(pub []byte, name, proposedID string) (Device, error) {
	if len(pub) != 32 {
		return Device{}, errors.New("public key is not 32 bytes")
	}
	var dev Device
	err := s.with(func(f *file) (bool, error) {
		if i := findKey(f, pub); i >= 0 {
			if f.Devices[i].Revoked() {
				return false, ErrRevoked
			}
			f.Devices[i].Name = name
			dev = f.Devices[i]
			return true, nil
		}
		id := proposedID
		if !idPattern.MatchString(id) || findID(f, id) >= 0 {
			id = freshID(f)
		}
		dev = Device{ID: id, Name: name, PublicKey: wire.EncodeKey(pub), PairedAt: s.now()}
		f.Devices = append(f.Devices, dev)
		return true, nil
	})
	return dev, err
}

// Revoke marks the device revoked. Revoking a revoked device changes
// nothing and returns it. ErrUnknown if no device has this id.
func (s *Store) Revoke(id string) (Device, error) {
	var dev Device
	err := s.with(func(f *file) (bool, error) {
		i := findID(f, id)
		if i < 0 {
			return false, ErrUnknown
		}
		if f.Devices[i].Revoked() {
			dev = f.Devices[i]
			return false, nil
		}
		t := s.now()
		f.Devices[i].RevokedAt = &t
		dev = f.Devices[i]
		return true, nil
	})
	return dev, err
}

// Touch sets the device's last-seen time to now.
func (s *Store) Touch(id string) error {
	return s.with(func(f *file) (bool, error) {
		i := findID(f, id)
		if i < 0 {
			return false, ErrUnknown
		}
		t := s.now()
		f.Devices[i].LastSeen = &t
		return true, nil
	})
}
