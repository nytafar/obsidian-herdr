//go:build windows

package config

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/nytafar/obsidian-herdr/relay/internal/perm"
)

// platformSocket: on Windows the control socket is a named pipe, named for
// this user's SID (pipe names are one namespace for every user of the
// machine), and for the directory when $GJETR_RELAY_HOME is set, so a second
// relay or a test never meets the default one.
func platformSocket(dir string, homeSet bool) (string, bool) {
	who := "user"
	if sid, err := perm.UserSID(); err == nil {
		who = sid.String()
	}
	name := `\\.\pipe\gjetr-relay-` + who
	if homeSet {
		sum := sha256.Sum256([]byte(strings.ToLower(dir)))
		name += "-" + hex.EncodeToString(sum[:6])
	}
	return name, true
}
