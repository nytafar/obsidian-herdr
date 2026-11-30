// Package ctlsock is the control socket's transport: where the daemon
// listens for its CLI, how the CLI dials it, and how each side makes sure the
// other is the same user.
//
// On Linux and macOS it is a Unix socket, created 0600 in a directory of the
// user's, and the daemon checks the peer's uid (SO_PEERCRED, LOCAL_PEERCRED).
//
// On Windows it is a named pipe, \\.\pipe\gjetr-relay-<user SID>[-<hash>]:
//   - the pipe's DACL allows only this user (protected, nothing inherited),
//     and this user owns it;
//   - remote clients are refused (PIPE_REJECT_REMOTE_CLIENTS);
//   - the daemon creates it as the pipe's first instance, so a pipe of that
//     name made earlier by anyone else makes the daemon refuse to start;
//   - the daemon checks the client's user SID by impersonating it at the
//     identification level, after reading its request, which is when Windows
//     allows it;
//   - the CLI checks the pipe's owner is this user before it sends anything,
//     so a pipe someone else made under the name is never talked to.
package ctlsock

import "errors"

// ErrOtherUser: the peer runs as another user.
var ErrOtherUser = errors.New("the control socket's peer is another user")
