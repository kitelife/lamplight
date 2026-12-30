package main

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestNativeThemeUsesThemeSurface(t *testing.T) {
	cases := []struct {
		theme   string
		dark    bool
		surface ui.Color
	}{
		{"auto", false, ui.Oklch(1, 0, 0)},
		{"auto", true, ui.Oklch(0.215, 0, 0)},
		{"xuanzhi", false, ui.Hex("#f1ece2")},
		{"xuanzhi-dimmed", false, ui.Hex("#e3dbcb")},
		{"canghai", true, ui.Hex("#12202b")},
		{"qingci", false, ui.Hex("#e1eae4")},
		{"xuanmo", true, ui.Hex("#1a1922")},
		{"xuanmo-dimmed", true, ui.Hex("#1e1d24")},
		{"unknown", false, ui.Oklch(1, 0, 0)},
	}
	for _, c := range cases {
		got := nativeTheme(c.theme, c.dark)
		if got.Background != c.surface {
			t.Fatalf("%s dark=%v: background = %+v, want %+v", c.theme, c.dark, got.Background, c.surface)
		}
		if got.Dark != c.dark {
			t.Fatalf("%s dark=%v: Dark = %v", c.theme, c.dark, got.Dark)
		}
	}
}
