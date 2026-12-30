package main

import (
	"fmt"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// nativePalette is the subset of the page's theme tokens the native title bar
// paints with. The values mirror src/registry/foundation.css ("auto") and
// src/theme-flavors.css; keep them in step when a flavor's palette changes.
type nativePalette struct {
	surface      style.Color
	surfaceMuted style.Color
	border       style.Color
	text         style.Color
	textMuted    style.Color
	accent       style.Color
	accentStrong style.Color
	accentText   style.Color
	danger       style.Color
	warning      style.Color
	success      style.Color
}

// nativeTheme builds the native UI theme for the reader's choice. Its
// background is the theme's --surface, the face of the tab column and the
// results pane, so the title bar lines up with them in every theme.
func nativeTheme(theme string, dark bool) *ui.Theme {
	base := ui.LightTheme()
	if dark {
		base = ui.DarkTheme()
	}
	p := nativePaletteFor(theme, dark)
	base.Dark = dark
	base.Background = p.surface
	base.Surface = p.surfaceMuted
	base.SurfaceHover = p.surfaceMuted
	base.SurfacePressed = p.surfaceMuted
	base.Border = p.border
	base.Text = p.text
	base.TextMuted = p.textMuted
	base.Accent = p.accent
	base.AccentHover = p.accentStrong
	base.AccentPressed = p.accentStrong
	base.AccentText = p.accentText
	base.Danger = p.danger
	base.Warning = p.warning
	base.Success = p.success
	base.Selection = p.accent.Alpha(0.25)
	base.Focus = p.accent.Alpha(0.55)
	return base
}

// nativePaletteFor resolves the tokens of a theme id, falling back to the
// app's own light or dark palette for "auto" and unknown ids.
func nativePaletteFor(theme string, dark bool) nativePalette {
	switch theme {
	case "xuanmo":
		return nativePalette{
			surface:      style.Hex("#1a1922"),
			surfaceMuted: style.Hex("#24222e"),
			border:       style.Hex("#343240"),
			text:         style.Hex("#d4cec4"),
			textMuted:    style.Hex("#8b8597"),
			accent:       style.Hex("#619ac3"),
			accentStrong: style.Hex("#74a6ca"),
			accentText:   style.Hex("#14131a"),
			danger:       style.Hex("#e25737"),
			warning:      style.Hex("#f28e16"),
			success:      style.Hex("#2bae85"),
		}
	case "xuanmo-dimmed":
		return nativePalette{
			surface:      style.Hex("#1e1d24"),
			surfaceMuted: style.Hex("#232129"),
			border:       style.Hex("#393643"),
			text:         style.Hex("#d8d2c6"),
			textMuted:    style.Hex("#8f8996"),
			accent:       style.Hex("#66a9c9"),
			accentStrong: style.Hex("#78b3cf"),
			accentText:   style.Hex("#19181e"),
			danger:       style.Hex("#e25737"),
			warning:      style.Hex("#b78b26"),
			success:      style.Hex("#69a794"),
		}
	case "xuanzhi":
		return nativePalette{
			surface:      style.Hex("#f1ece2"),
			surfaceMuted: style.Hex("#ede7db"),
			border:       style.Hex("#d6ccb9"),
			text:         style.Hex("#35322d"),
			textMuted:    style.Hex("#746b5e"),
			accent:       style.Hex("#0f59a4"),
			accentStrong: style.Hex("#0d4e90"),
			accentText:   style.Hex("#f7f4ed"),
			danger:       style.Hex("#c23142"),
			warning:      style.Hex("#b14b28"),
			success:      style.Hex("#1a6840"),
		}
	case "xuanzhi-dimmed":
		return nativePalette{
			surface:      style.Hex("#e3dbcb"),
			surfaceMuted: style.Hex("#e0d8c7"),
			border:       style.Hex("#cbc0ab"),
			text:         style.Hex("#2f2b25"),
			textMuted:    style.Hex("#665f53"),
			accent:       style.Hex("#144a74"),
			accentStrong: style.Hex("#124166"),
			accentText:   style.Hex("#f3eee3"),
			danger:       style.Hex("#82111f"),
			warning:      style.Hex("#873d24"),
			success:      style.Hex("#1a6840"),
		}
	case "canghai":
		return nativePalette{
			surface:      style.Hex("#12202b"),
			surfaceMuted: style.Hex("#172733"),
			border:       style.Hex("#29404f"),
			text:         style.Hex("#c8d4dd"),
			textMuted:    style.Hex("#788d9f"),
			accent:       style.Hex("#63bbd0"),
			accentStrong: style.Hex("#76c3d6"),
			accentText:   style.Hex("#0d1822"),
			danger:       style.Hex("#e25737"),
			warning:      style.Hex("#d6a01d"),
			success:      style.Hex("#1ba784"),
		}
	case "qingci":
		return nativePalette{
			surface:      style.Hex("#e1eae4"),
			surfaceMuted: style.Hex("#e2ebe5"),
			border:       style.Hex("#c7d5cc"),
			text:         style.Hex("#2b333e"),
			textMuted:    style.Hex("#5f6b67"),
			accent:       style.Hex("#126e82"),
			accentStrong: style.Hex("#106172"),
			accentText:   style.Hex("#f2f8f4"),
			danger:       style.Hex("#82111f"),
			warning:      style.Hex("#b14b28"),
			success:      style.Hex("#1a6840"),
		}
	}
	if dark {
		return nativePalette{
			surface:      style.Oklch(0.215, 0, 0),
			surfaceMuted: style.Oklch(0.26, 0, 0),
			border:       style.Oklch(0.29, 0, 0),
			text:         style.Oklch(0.96, 0, 0),
			textMuted:    style.Oklch(0.64, 0, 0),
			accent:       style.Oklch(0.80, 0, 0),
			accentStrong: style.Oklch(0.91, 0, 0),
			accentText:   style.Oklch(0.19, 0, 0),
			danger:       style.Oklch(0.71, 0.155, 8),
			warning:      style.Oklch(0.83, 0.12, 78),
			success:      style.Oklch(0.79, 0.14, 162),
		}
	}
	return nativePalette{
		surface:      style.Oklch(1, 0, 0),
		surfaceMuted: style.Oklch(0.978, 0, 0),
		border:       style.Oklch(0.935, 0, 0),
		text:         style.Oklch(0.15, 0, 0),
		textMuted:    style.Oklch(0.59, 0, 0),
		accent:       style.Oklch(0.33, 0, 0),
		accentStrong: style.Oklch(0.24, 0, 0),
		accentText:   style.Oklch(1, 0, 0),
		danger:       style.Oklch(0.53, 0.18, 10),
		warning:      style.Oklch(0.55, 0.12, 68),
		success:      style.Oklch(0.50, 0.12, 162),
	}
}

// colorHex formats a color for Window.SetBackgroundColor.
func colorHex(c style.Color) string {
	return fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B)
}
