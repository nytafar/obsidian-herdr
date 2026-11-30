package hcfind

import (
	"testing"

	"github.com/nytafar/obsidian-herdr/relay/internal/runner"
)

func TestVersion(t *testing.T) {
	f := &runner.Fake{Answers: map[string]runner.Result{"hc --version": runner.OK("hc 0.1.19\n")}}
	if v, err := Version(f, "/x/hc"); err != nil || v != "0.1.19" {
		t.Fatal(v, err)
	}
	f.Answers["hc --version"] = runner.Fail("boom")
	if _, err := Version(f, "/x/hc"); err == nil {
		t.Fatal("no error")
	}
}
