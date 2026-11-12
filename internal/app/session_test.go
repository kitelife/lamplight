package app

import (
	"strings"
	"testing"
)

func TestSessionRejectsBadPayloads(t *testing.T) {
	s := newSession()
	if err := s.Save("not json"); err == nil {
		t.Fatal("invalid JSON was accepted")
	}
	// Valid JSON, but past the size bound.
	if err := s.Save(`"` + strings.Repeat("a", sessionLimit) + `"`); err == nil {
		t.Fatal("an oversized session was accepted")
	}
}
