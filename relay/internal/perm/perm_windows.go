//go:build windows

package perm

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	userOnce sync.Once
	userSID  *windows.SID
	userErr  error
)

// UserSID is the SID of the user this process runs as. It is the same
// whether the process is elevated or not.
func UserSID() (*windows.SID, error) {
	userOnce.Do(func() {
		tu, err := windows.GetCurrentProcessToken().GetTokenUser()
		if err != nil {
			userErr = err
			return
		}
		userSID, userErr = tu.User.Sid.Copy()
	})
	return userSID, userErr
}

// sddl is the security descriptor for a private file or directory: owned by
// this user, a protected DACL that allows full control to this user and to
// SYSTEM only. For a directory the entries are inherited by what is made in
// it, so devices.json, its lock and its temporary files are private too.
func sddl(dir bool) (string, error) {
	sid, err := UserSID()
	if err != nil {
		return "", err
	}
	inherit := ""
	if dir {
		inherit = "OICI"
	}
	u := sid.String()
	return "O:" + u + "D:P(A;" + inherit + ";FA;;;" + u + ")(A;" + inherit + ";FA;;;SY)", nil
}

func securityAttributes(dir bool) (*windows.SecurityAttributes, error) {
	s, err := sddl(dir)
	if err != nil {
		return nil, err
	}
	sd, err := windows.SecurityDescriptorFromString(s)
	if err != nil {
		return nil, err
	}
	return &windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}, nil
}

// MkdirAll makes dir and its parents. dir itself, when it makes it, is
// private (this user and SYSTEM); an existing one is left as it is, as on
// Unix. Parents get the ACL they inherit.
func MkdirAll(dir string) error {
	if st, err := os.Stat(dir); err == nil {
		if st.IsDir() {
			return nil
		}
		return &os.PathError{Op: "mkdir", Path: dir, Err: syscall.ENOTDIR}
	}
	if parent := filepath.Dir(dir); parent != dir {
		if err := os.MkdirAll(parent, 0o755); err != nil {
			return err
		}
	}
	sa, err := securityAttributes(true)
	if err != nil {
		return err
	}
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	if err := windows.CreateDirectory(p, sa); err != nil {
		if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			return nil
		}
		return &os.PathError{Op: "mkdir", Path: dir, Err: err}
	}
	return nil
}

// CreateExcl creates path for writing with the private DACL from the start,
// failing with an error that matches os.ErrExist when it is there already.
func CreateExcl(path string) (*os.File, error) {
	sa, err := securityAttributes(false)
	if err != nil {
		return nil, err
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(p, windows.GENERIC_WRITE, 0, sa, windows.CREATE_NEW, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(h), path), nil
}

// protectInfo sets the DACL only, protected from inheritance. The owner is
// left as it is: a file this user made is theirs (or, made elevated, the
// Administrators group's), and Exposed checks it.
const protectInfo = windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION

func privateDACL() (*windows.ACL, error) {
	s, err := sddl(false)
	if err != nil {
		return nil, err
	}
	sd, err := windows.SecurityDescriptorFromString(s)
	if err != nil {
		return nil, err
	}
	dacl, _, err := sd.DACL()
	return dacl, err
}

// Protect gives path the private DACL: this user and SYSTEM, nothing
// inherited.
func Protect(path string) error {
	dacl, err := privateDACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, protectInfo, nil, nil, dacl, nil)
}

// ProtectFile is Protect for an open file, by its name: os.CreateTemp's
// handle has no WRITE_DAC.
func ProtectFile(f *os.File) error { return Protect(f.Name()) }

// What another account must not be granted on a private file: reading or
// changing its data, or its DACL or owner.
const exposingRights = windows.FILE_READ_DATA | windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA |
	windows.WRITE_DAC | windows.WRITE_OWNER | windows.GENERIC_READ | windows.GENERIC_WRITE |
	windows.GENERIC_ALL | windows.MAXIMUM_ALLOWED

// Exposed reports whether anyone but this user, SYSTEM and the
// Administrators group (and OWNER RIGHTS, the owner) may read or change
// path, or owns it: an allow entry
// of the DACL that applies to the file itself grants another SID data or
// DACL rights, or there is no DACL at all (which allows everyone). A missing
// or unreadable file is not exposed. Administrators are allowed as root is
// on Unix, where 0600 does not keep root out either.
func Exposed(path string) bool {
	if _, err := os.Stat(path); err != nil {
		return false
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	trusted, err := trustedSIDs()
	if err != nil {
		return false
	}
	if owner, _, err := sd.Owner(); err == nil && owner != nil && !anyEqual(owner, trusted) {
		return true
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return false
	}
	if dacl == nil {
		return true
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return true
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			continue // deny entries narrow access; others do not apply to files here
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		if uint32(ace.Mask)&uint32(exposingRights) == 0 {
			continue
		}
		if !anyEqual(aceSID(ace), trusted) {
			return true
		}
	}
	return false
}

func aceSID(ace *windows.ACCESS_ALLOWED_ACE) *windows.SID {
	return (*windows.SID)(unsafe.Pointer(&ace.SidStart))
}

func trustedSIDs() ([]*windows.SID, error) {
	u, err := UserSID()
	if err != nil {
		return nil, err
	}
	sys, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return nil, err
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return nil, err
	}
	// OWNER RIGHTS stands for whoever owns the file, which is checked apart.
	owner, err := windows.StringToSid("S-1-3-4")
	if err != nil {
		return nil, err
	}
	return []*windows.SID{u, sys, admins, owner}, nil
}

func anyEqual(s *windows.SID, list []*windows.SID) bool {
	for _, t := range list {
		if windows.EqualSid(s, t) {
			return true
		}
	}
	return false
}

// FixCommand is what makes path private by hand: the relay does it itself
// when it starts, so restarting the service is the fix.
func FixCommand(path string) string {
	return "gjetr-relay service install (the relay makes " + filepath.Base(path) + " private when it starts)"
}
