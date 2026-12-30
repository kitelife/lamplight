package main

import (
	"testing"

	"github.com/egoist/mygo/style"
)

func TestNativeThemeUsesThemeSurface(t *testing.T) {
	cases := []struct {
		theme   string
		dark    bool
		surface style.Color
	}{
		{"auto", false, style.Oklch(1, 0, 0)},
		{"auto", true, style.Oklch(0.215, 0, 0)},
		{"xuanzhi", false, style.Hex("#f1ece2")},
		{"xuanzhi-dimmed", false, style.Hex("#e3dbcb")},
		{"canghai", true, style.Hex("#12202b")},
		{"qingci", false, style.Hex("#e1eae4")},
		{"xuanmo", true, style.Hex("#1a1922")},
		{"xuanmo-dimmed", true, style.Hex("#1e1d24")},
		{"unknown", false, style.Oklch(1, 0, 0)},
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
