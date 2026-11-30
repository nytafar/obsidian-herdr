// Package wire holds what the relay and its clients must agree on byte for
// byte: the subprotocol, the Noise prologue and patterns, the handshake
// payloads, the invite id and the close codes. It is the Go side of the spec's
// section 8 ("Pinned at build start"); the JS client follows the same text.
package wire

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"

	"github.com/flynn/noise"
)

// Subprotocol is the one WebSocket subprotocol this relay speaks.
const Subprotocol = "gjetr-relay.1"

// Prologue is mixed into both handshakes: the version string, one space, the
// subprotocol. 27 ASCII bytes. A downgrade changes it and fails the handshake.
const Prologue = "gjetr-relay/1 " + Subprotocol

// ProtocolVersion is the number in /status and `version --json`.
const ProtocolVersion = 1

// MaxMessage is the largest Noise message, so the largest WebSocket message.
const MaxMessage = noise.MaxMsgLen // 65535

// MaxPlaintext is the most hc stream one transport message carries.
const MaxPlaintext = MaxMessage - 16 // 65519

// CipherSuite is 25519_ChaChaPoly_SHA256, the same for both patterns.
var CipherSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)

// Modes carried in the first message's payload.
const (
	ModeSession = "session"
	ModePair    = "pair"
)

// Hello is the payload of handshake message 1 (initiator to relay).
// Invite is set only in pairing (IKpsk2).
type Hello struct {
	Device string `json:"device"`
	Client string `json:"client"`
	Mode   string `json:"mode"`
	Invite string `json:"invite,omitempty"`
}

// Reply is the payload of handshake message 2 (relay to initiator), in both
// patterns. In pairing, DeviceID is the id the device will get.
type Reply struct {
	Relay    string `json:"relay"`
	DeviceID string `json:"device_id"`
}

// Confirm is the phone's first transport message in pairing.
type Confirm struct {
	Confirm string `json:"confirm"`
}

// ConfirmValue is the only accepted Confirm.Confirm.
const ConfirmValue = "pair"

// Paired is the relay's one transport message after a good confirmation.
type Paired struct {
	Paired   bool   `json:"paired"`
	DeviceID string `json:"device_id"`
}

// Close codes (spec section 1). The phone acts on the code, never the reason.
const (
	CloseNormal        = 1000
	CloseInternal      = 1011 // the relay could not read its own state; not in the spec's table, so "the network" to the phone
	CloseUnknownDevice = 4001
	CloseRevoked       = 4002
	CloseInvite        = 4003
	CloseHcExited      = 4010
	CloseHcMissing     = 4011
	CloseShutdown      = 4020
	CloseTooMany       = 4029
	CloseProtocol      = 4400
)

// IKConfig returns the Noise config for a normal session (Noise_IK).
// For the responder, peerStatic is nil.
func IKConfig(initiator bool, static noise.DHKey, peerStatic []byte) noise.Config {
	return noise.Config{
		CipherSuite:   CipherSuite,
		Pattern:       noise.HandshakeIK,
		Initiator:     initiator,
		Prologue:      []byte(Prologue),
		StaticKeypair: static,
		PeerStatic:    peerStatic,
	}
}

// IKpsk2Config returns the Noise config for pairing (Noise_IKpsk2). psk may be
// nil for the responder, which learns which invite to use from message 1 and
// sets the PSK before writing message 2 (the PSK is first used there).
func IKpsk2Config(initiator bool, static noise.DHKey, peerStatic, psk []byte) noise.Config {
	c := IKConfig(initiator, static, peerStatic)
	c.PresharedKey = psk
	c.PresharedKeyPlacement = 2
	return c
}

// InviteID is base64url(SHA-256(secret)) cut to its first 22 characters.
func InviteID(secret []byte) string {
	sum := sha256.Sum256(secret)
	return base64.RawURLEncoding.EncodeToString(sum[:])[:22]
}

// EncodeKey writes a 32-byte key as base64url without padding.
func EncodeKey(k []byte) string { return base64.RawURLEncoding.EncodeToString(k) }

// DecodeKey reads a base64url key without padding and requires 32 bytes.
func DecodeKey(s string) ([]byte, error) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	if len(b) != 32 {
		return nil, errors.New("key is not 32 bytes")
	}
	return b, nil
}

// CanonicalKey reports whether k is the one encoding of its X25519 public
// key: 32 bytes, bit 255 clear, and a value below p = 2^255 - 19. X25519
// ignores bit 255 and reduces mod p, so without this check one key has
// several byte strings, and a revoked key could pass as a new one. Keys
// made by X25519 itself are always canonical.
func CanonicalKey(k []byte) bool {
	if len(k) != 32 || k[31]&0x80 != 0 {
		return false
	}
	// Below p unless k is 2^255-19 .. 2^255-1: 0xed..0xff, then 30 bytes of
	// 0xff, then 0x7f (little-endian).
	if k[31] != 0x7f || k[0] < 0xed {
		return true
	}
	for _, b := range k[1:31] {
		if b != 0xff {
			return true
		}
	}
	return false
}
