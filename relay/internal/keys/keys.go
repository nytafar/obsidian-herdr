// Package keys loads the relay's static X25519 key from relay.key, making it
// on first use. The file holds the 32 raw private-key bytes, private to this
// user (mode 0600; on Windows a DACL for this user and SYSTEM, package perm). An
// existing file of the wrong size is an error, never overwritten: losing the
// key means pairing every device again.
package keys

import (
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/flynn/noise"
	"golang.org/x/crypto/curve25519"

	"github.com/nytafar/obsidian-herdr/relay/internal/perm"
)

// FileName is the key file's name in the config directory.
const FileName = "relay.key"

// LoadOrCreate returns the key in dir/relay.key, creating it if missing.
func LoadOrCreate(dir string) (noise.DHKey, error) {
	if k, err := Load(dir); err == nil || !errors.Is(err, os.ErrNotExist) {
		return k, err
	}
	if err := perm.MkdirAll(dir); err != nil {
		return noise.DHKey{}, err
	}
	priv := make([]byte, 32)
	if _, err := rand.Read(priv); err != nil {
		return noise.DHKey{}, err
	}
	path := filepath.Join(dir, FileName)
	f, err := perm.CreateExcl(path)
	if errors.Is(err, os.ErrExist) {
		return Load(dir) // another process made it first
	}
	if err != nil {
		return noise.DHKey{}, err
	}
	if _, err := f.Write(priv); err != nil {
		f.Close()
		os.Remove(path)
		return noise.DHKey{}, err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return noise.DHKey{}, err
	}
	if err := f.Close(); err != nil {
		return noise.DHKey{}, err
	}
	return fromPrivate(priv)
}

// Load reads dir/relay.key. A missing file returns an error wrapping
// os.ErrNotExist.
func Load(dir string) (noise.DHKey, error) {
	path := filepath.Join(dir, FileName)
	priv, err := os.ReadFile(path)
	if err != nil {
		return noise.DHKey{}, err
	}
	if len(priv) != 32 {
		return noise.DHKey{}, fmt.Errorf("%s holds %d bytes, not 32; refusing to use or replace it", path, len(priv))
	}
	return fromPrivate(priv)
}

// Insecure reports whether the key file is readable by group or others (on
// Windows: by any account but this user, SYSTEM and Administrators).
func Insecure(dir string) bool {
	return perm.Exposed(filepath.Join(dir, FileName))
}

// MakePrivate tightens the key file to this user.
func MakePrivate(dir string) error {
	return perm.Protect(filepath.Join(dir, FileName))
}

// FixCommand is what a person runs to make the key file private.
func FixCommand(dir string) string {
	return perm.FixCommand(filepath.Join(dir, FileName))
}

func fromPrivate(priv []byte) (noise.DHKey, error) {
	pub, err := curve25519.X25519(priv, curve25519.Basepoint)
	if err != nil {
		return noise.DHKey{}, err
	}
	return noise.DHKey{Private: priv, Public: pub}, nil
}
