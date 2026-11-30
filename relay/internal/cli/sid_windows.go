//go:build windows

package cli

import "github.com/nytafar/obsidian-herdr/relay/internal/perm"

func userSID() string {
	if sid, err := perm.UserSID(); err == nil {
		return sid.String()
	}
	return ""
}
