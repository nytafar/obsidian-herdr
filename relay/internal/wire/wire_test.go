package wire

import (
	"strings"
	"testing"

	"github.com/flynn/noise"
)

func TestPrologueIs27Bytes(t *testing.T) {
	if Prologue != "gjetr-relay/1 gjetr-relay.1" || len(Prologue) != 27 {
		t.Fatalf("%q", Prologue)
	}
}

func TestMaxPlaintext(t *testing.T) {
	if MaxMessage != 65535 || MaxPlaintext != 65519 {
		t.Fatal(MaxMessage, MaxPlaintext)
	}
}

// Fixed vectors so the JS side can check its invite id against the same
// number: SHA-256 of 32 zero bytes is 66687aad…0d5f2925, whose base64url is
// Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKSU; the id is its first 22
// characters.
func TestInviteIDVectors(t *testing.T) {
	zero := make([]byte, 32)
	if got := InviteID(zero); got != "Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKSU"[:22] {
		t.Fatalf("zero: %s", got)
	}
	seq := make([]byte, 32)
	for i := range seq {
		seq[i] = byte(i)
	}
	if got := InviteID(seq); len(got) != 22 || strings.ContainsAny(got, "+/=") {
		t.Fatalf("seq: %s", got)
	}
}

// The relay's pattern fallback rests on two facts: message 1 of IKpsk2 reads
// with any PSK (or none), and it does not read as IK, nor IK's as IKpsk2.
func TestMessage1ReadsTheSameWithAnyPSK(t *testing.T) {
	relay, phone := mustKey(t), mustKey(t)
	psk := make([]byte, 32)
	psk[0] = 1
	init, _ := noise.NewHandshakeState(IKpsk2Config(true, phone, relay.Public, psk))
	m1, _, _, err := init.WriteMessage(nil, []byte(`{"mode":"pair"}`))
	if err != nil {
		t.Fatal(err)
	}
	noPSK, _ := noise.NewHandshakeState(IKpsk2Config(false, relay, nil, nil))
	if p, _, _, err := noPSK.ReadMessage(nil, m1); err != nil || string(p) != `{"mode":"pair"}` {
		t.Fatalf("no PSK: %v", err)
	}
	otherPSK, _ := noise.NewHandshakeState(IKpsk2Config(false, relay, nil, make([]byte, 32)))
	if _, _, _, err := otherPSK.ReadMessage(nil, m1); err != nil {
		t.Fatalf("other PSK: %v", err)
	}
	asIK, _ := noise.NewHandshakeState(IKConfig(false, relay, nil))
	if _, _, _, err := asIK.ReadMessage(nil, m1); err == nil {
		t.Fatal("IKpsk2 message 1 read as IK")
	}

	ikInit, _ := noise.NewHandshakeState(IKConfig(true, phone, relay.Public))
	ik1, _, _, _ := ikInit.WriteMessage(nil, []byte(`{}`))
	asPSK, _ := noise.NewHandshakeState(IKpsk2Config(false, relay, nil, nil))
	if _, _, _, err := asPSK.ReadMessage(nil, ik1); err == nil {
		t.Fatal("IK message 1 read as IKpsk2")
	}
}

// A different prologue fails message 1.
func TestPrologueBindsTheHandshake(t *testing.T) {
	relay, phone := mustKey(t), mustKey(t)
	cfg := IKConfig(true, phone, relay.Public)
	cfg.Prologue = []byte("gjetr-relay/1 gjetr-relay.2")
	init, _ := noise.NewHandshakeState(cfg)
	m1, _, _, _ := init.WriteMessage(nil, nil)
	resp, _ := noise.NewHandshakeState(IKConfig(false, relay, nil))
	if _, _, _, err := resp.ReadMessage(nil, m1); err == nil {
		t.Fatal("read with another prologue")
	}
}

func mustKey(t *testing.T) noise.DHKey {
	k, err := CipherSuite.GenerateKeypair(nil)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestKeys(t *testing.T) {
	k := make([]byte, 32)
	k[0] = 0xfb
	s := EncodeKey(k)
	if strings.ContainsAny(s, "+/=") || len(s) != 43 {
		t.Fatal(s)
	}
	back, err := DecodeKey(s)
	if err != nil || back[0] != 0xfb {
		t.Fatal(err)
	}
	if _, err := DecodeKey(s + "="); err == nil {
		t.Fatal("padding accepted")
	}
	if _, err := DecodeKey(EncodeKey(k[:31])); err == nil {
		t.Fatal("31 bytes accepted")
	}
}

func TestCanonicalKey(t *testing.T) {
	key := make([]byte, 32)
	key[0] = 9
	if !CanonicalKey(key) {
		t.Fatal("the base point refused")
	}
	high := append([]byte(nil), key...)
	high[31] |= 0x80
	if CanonicalKey(high) {
		t.Fatal("bit 255 accepted")
	}
	p := make([]byte, 32)
	for i := range p {
		p[i] = 0xff
	}
	p[0], p[31] = 0xed, 0x7f
	if CanonicalKey(p) {
		t.Fatal("p accepted")
	}
	p[0] = 0xec
	if !CanonicalKey(p) {
		t.Fatal("p-1 refused")
	}
	if CanonicalKey(key[:31]) {
		t.Fatal("short key accepted")
	}
}
