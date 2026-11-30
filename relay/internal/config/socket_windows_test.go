//go:build windows

package config

import (
	"strings"
	"testing"

	"github.com/nytafar/obsidian-herdr/relay/internal/perm"
)

func TestWindowsPipe(t *testing.T) {
	sid, err := perm.UserSID()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(EnvSocket, "")
	t.Setenv(EnvHome, "")
	if s := ControlSocket(`C:\Users\x\.config\gjetr-relay`); s != `\\.\pipe\gjetr-relay-`+sid.String() {
		t.Fatal(s)
	}
	t.Setenv(EnvHome, `C:\relay-a`)
	a := ControlSocket(`C:\relay-a`)
	b := ControlSocket(`C:\relay-b`)
	if !strings.HasPrefix(a, `\\.\pipe\gjetr-relay-`+sid.String()+"-") || a == b {
		t.Fatal(a, b)
	}
	if ControlSocket(`C:\RELAY-A`) != a {
		t.Fatal("the same folder in another case is another pipe")
	}
	t.Setenv(EnvSocket, `\\.\pipe\mine`)
	if s := ControlSocket(`C:\relay-a`); s != `\\.\pipe\mine` {
		t.Fatal(s)
	}
}
