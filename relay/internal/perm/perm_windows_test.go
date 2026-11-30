//go:build windows

package perm

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func setDACL(t *testing.T, path, sddl string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		t.Fatal(err)
	}
}

// entries lists the SIDs the DACL allows, and whether it is protected.
func entries(t *testing.T, path string) ([]string, bool) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	ctl, _, _ := sd.Control()
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatal(err)
		}
		out = append(out, aceSID(ace).String())
	}
	return out, ctl&windows.SE_DACL_PROTECTED != 0
}

func onlyUserAndSystem(t *testing.T, path string) {
	t.Helper()
	me, _ := UserSID()
	got, protected := entries(t, path)
	if !protected {
		t.Fatalf("%s: DACL inherits", path)
	}
	for _, s := range got {
		if s != me.String() && s != "S-1-5-18" {
			t.Fatalf("%s: allows %s (%v)", path, s, got)
		}
	}
	if len(got) == 0 {
		t.Fatalf("%s: empty DACL", path)
	}
}

func TestPrivateDirAndFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "a", "gjetr-relay")
	if err := MkdirAll(dir); err != nil {
		t.Fatal(err)
	}
	onlyUserAndSystem(t, dir)
	if err := MkdirAll(dir); err != nil {
		t.Fatal("again:", err)
	}
	key := filepath.Join(dir, "relay.key")
	f, err := CreateExcl(key)
	if err != nil {
		t.Fatal(err)
	}
	f.Write([]byte("k"))
	f.Close()
	onlyUserAndSystem(t, key)
	if Exposed(key) {
		t.Fatal("a private key reported exposed")
	}
	if _, err := CreateExcl(key); !errors.Is(err, os.ErrExist) {
		t.Fatalf("second create: %v", err)
	}
	// Made in the private folder, a file inherits its entries.
	other := filepath.Join(dir, "devices.json")
	os.WriteFile(other, []byte("{}"), 0o600)
	if Exposed(other) {
		t.Fatal("a file in the private folder reported exposed")
	}
}

func TestExposedAndProtect(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.key")
	os.WriteFile(path, []byte("k"), 0o600)
	setDACL(t, path, "D:P(A;;FA;;;OW)(A;;FR;;;BU)")
	if !Exposed(path) {
		t.Fatal("readable by Users, not reported")
	}
	if err := Protect(path); err != nil {
		t.Fatal(err)
	}
	onlyUserAndSystem(t, path)
	if Exposed(path) {
		t.Fatal("still exposed after Protect")
	}
	// Administrators are allowed, as root is on Unix.
	setDACL(t, path, "D:P(A;;FA;;;OW)(A;;FA;;;BA)(A;;FA;;;SY)")
	if Exposed(path) {
		t.Fatal("Administrators reported as exposure")
	}
	// Rights that neither read nor change it do not count.
	setDACL(t, path, "D:P(A;;FA;;;OW)(A;;0x100000;;;WD)")
	if Exposed(path) {
		t.Fatal("SYNCHRONIZE for Everyone reported as exposure")
	}
	if Exposed(filepath.Join(t.TempDir(), "missing")) {
		t.Fatal("a missing file is exposed")
	}
	f, _ := os.CreateTemp(filepath.Dir(path), ".devices-*.json")
	defer f.Close()
	if err := ProtectFile(f); err != nil {
		t.Fatal(err)
	}
	onlyUserAndSystem(t, f.Name())
}
