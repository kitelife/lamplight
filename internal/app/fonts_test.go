package app

import (
	"strings"
	"testing"
)

func TestFontsList(t *testing.T) {
	svc := newFonts()
	families, err := svc.List()
	if err != nil {
		t.Skipf("system fonts unavailable: %v", err)
	}
	if len(families) == 0 {
		t.Fatal("system font list is empty")
	}
	for i := 1; i < len(families); i++ {
		if strings.ToLower(families[i-1]) > strings.ToLower(families[i]) {
			t.Fatalf("font list is not sorted: %q before %q", families[i-1], families[i])
		}
	}
	// The service hands out a copy: a caller sorting it must not disturb
	// the cached list.
	first := families[0]
	families[0] = "mutated"
	again, err := svc.List()
	if err != nil || len(again) == 0 || again[0] != first {
		t.Fatalf("font list cache was mutated: %+v, %v", again, err)
	}
}
