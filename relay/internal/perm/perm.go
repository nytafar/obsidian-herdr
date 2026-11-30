// Package perm keeps the relay's files to their owner: the config directory,
// relay.key and devices.json.
//
// On Linux and macOS that is the mode bits, 0700 for the directory and 0600
// for files, as the relay has always set them. On Windows the mode bits mean
// nothing (Go maps them to the read-only flag), so the same promise is kept
// with the file's DACL: a protected DACL (no inherited entries) that allows
// only this user and SYSTEM, with this user as owner. SYSTEM stands where root
// does on Unix: it can read anything anyway, and backup and indexing run as it.
package perm
