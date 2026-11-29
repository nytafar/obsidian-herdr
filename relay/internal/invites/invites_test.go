package invites

import (
	"testing"
	"time"

	"github.com/nytafar/obsidian-herdr/relay/internal/devices"
	"github.com/nytafar/obsidian-herdr/relay/internal/wire"
)

func TestCreateLiveSpend(t *testing.T) {
	b := NewBook()
	inv, done, err := b.Create("Pixel")
	if err != nil {
		t.Fatal(err)
	}
	if len(inv.Secret) != 32 || inv.ID != wire.InviteID(inv.Secret) {
		t.Fatal("secret or id")
	}
	if d := time.Until(inv.ExpiresAt); d < 9*time.Minute || d > 10*time.Minute {
		t.Fatal(d)
	}
	if _, ok := b.Live(inv.ID); !ok {
		t.Fatal("not live")
	}
	if !b.Spend(inv.ID) {
		t.Fatal("spend")
	}
	if b.Spend(inv.ID) {
		t.Fatal("spent twice")
	}
	if _, ok := b.Live(inv.ID); ok {
		t.Fatal("live after spend")
	}
	dev := &devices.Device{ID: "d_000000000001"}
	b.Finish(inv.ID, dev)
	if o := <-done; o.Device != dev {
		t.Fatal(o)
	}
}

func TestExpiry(t *testing.T) {
	b := NewBook()
	now := time.Unix(1000, 0)
	b.Now = func() time.Time { return now }
	inv, done, _ := b.Create("Pixel")
	now = now.Add(TTL)
	if _, ok := b.Live(inv.ID); ok {
		t.Fatal("live at expiry")
	}
	if b.Spend(inv.ID) {
		t.Fatal("spent after expiry")
	}
	b.Create("other") // collects the expired one
	select {
	case o := <-done:
		if o.Device != nil {
			t.Fatal(o)
		}
	default:
		t.Fatal("waiter not told")
	}
}

func TestFiveFailuresSpend(t *testing.T) {
	b := NewBook()
	inv, done, _ := b.Create("Pixel")
	for range MaxFailures - 1 {
		b.Fail(inv.ID)
	}
	if _, ok := b.Live(inv.ID); !ok {
		t.Fatal("spent early")
	}
	b.Fail(inv.ID)
	if _, ok := b.Live(inv.ID); ok {
		t.Fatal("live after five failures")
	}
	if o := <-done; o.Device != nil {
		t.Fatal(o)
	}
}

func TestUnknownID(t *testing.T) {
	b := NewBook()
	if _, ok := b.Live("nope"); ok || b.Spend("nope") {
		t.Fatal("unknown id accepted")
	}
	b.Fail("nope")
	b.Finish("nope", nil)
}

func TestInFlightPairingSurvivesCollection(t *testing.T) {
	b := NewBook()
	now := time.Unix(1000, 0)
	b.Now = func() time.Time { return now }
	inv, done, _ := b.Create("Pixel")
	b.Spend(inv.ID)
	now = now.Add(TTL)
	b.Create("other")
	dev := &devices.Device{ID: "d_000000000001"}
	b.Finish(inv.ID, dev)
	if o := <-done; o.Device != dev {
		t.Fatal("in-flight pairing lost its waiter")
	}
}

func TestNames(t *testing.T) {
	for _, n := range []string{"Pixel", "S22+ (Lasse)", "Телефон"} {
		if !ValidName(n) {
			t.Fatal(n)
		}
	}
	for _, n := range []string{"", "a\tb", "a\x00", string([]byte{0xff}), "12345678901234567890123456789012345678901234567890123456789012345"} {
		if ValidName(n) {
			t.Fatalf("%q", n)
		}
	}
}

func TestLiveCap(t *testing.T) {
	b := NewBook()
	for range MaxLive {
		if _, _, err := b.Create("x"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := b.Create("x"); err != ErrTooMany {
		t.Fatal(err)
	}
}

func TestCancelSpendsAnUnclaimedInvite(t *testing.T) {
	b := NewBook()
	inv, done, err := b.Create("Pixel")
	if err != nil {
		t.Fatal(err)
	}
	b.Cancel(inv.ID)
	if _, ok := b.Live(inv.ID); ok {
		t.Fatal("live after cancel")
	}
	if b.Spend(inv.ID) {
		t.Fatal("a cancelled invite paired")
	}
	if o := <-done; o.Device != nil {
		t.Fatal(o)
	}
}

func TestCancelLeavesAClaimedInviteToFinish(t *testing.T) {
	b := NewBook()
	inv, done, _ := b.Create("Pixel")
	if !b.Spend(inv.ID) {
		t.Fatal("spend")
	}
	b.Cancel(inv.ID)
	dev := &devices.Device{ID: "d_000000000001"}
	b.Finish(inv.ID, dev)
	if o := <-done; o.Device != dev {
		t.Fatal("the pairing in flight lost its outcome")
	}
}
