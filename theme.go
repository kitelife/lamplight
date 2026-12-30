package main

import (
	"fmt"

	"github.com/egoist/mygo/ui"
)

// nativePalette is the subset of the page's theme tokens the native title bar
// paints with. The values mirror src/registry/foundation.css ("auto") and
// src/theme-flavors.css; keep them in step when a flavor's palette changes.
type nativePalette struct {
	surface      ui.Color
	surfaceMuted ui.Color
	border       ui.Color
	text         ui.Color
	textMuted    ui.Color
	accent       ui.Color
	accentStrong ui.Color
	accentText   ui.Color
	danger       ui.Color
	warning      ui.Color
	success      ui.Color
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
			surface:      ui.Hex("#1a1922"),
			surfaceMuted: ui.Hex("#24222e"),
			border:       ui.Hex("#343240"),
			text:         ui.Hex("#d4cec4"),
			textMuted:    ui.Hex("#8b8597"),
			accent:       ui.Hex("#619ac3"),
			accentStrong: ui.Hex("#74a6ca"),
			accentText:   ui.Hex("#14131a"),
			danger:       ui.Hex("#e25737"),
			warning:      ui.Hex("#f28e16"),
			success:      ui.Hex("#2bae85"),
		}
	case "xuanmo-dimmed":
		return nativePalette{
			surface:      ui.Hex("#1e1d24"),
			surfaceMuted: ui.Hex("#232129"),
			border:       ui.Hex("#393643"),
			text:         ui.Hex("#d8d2c6"),
			textMuted:    ui.Hex("#8f8996"),
			accent:       ui.Hex("#66a9c9"),
			accentStrong: ui.Hex("#78b3cf"),
			accentText:   ui.Hex("#19181e"),
			danger:       ui.Hex("#e25737"),
			warning:      ui.Hex("#b78b26"),
			success:      ui.Hex("#69a794"),
		}
	case "xuanzhi":
		return nativePalette{
			surface:      ui.Hex("#f1ece2"),
			surfaceMuted: ui.Hex("#ede7db"),
			border:       ui.Hex("#d6ccb9"),
			text:         ui.Hex("#35322d"),
			textMuted:    ui.Hex("#746b5e"),
			accent:       ui.Hex("#0f59a4"),
			accentStrong: ui.Hex("#0d4e90"),
			accentText:   ui.Hex("#f7f4ed"),
			danger:       ui.Hex("#c23142"),
			warning:      ui.Hex("#b14b28"),
			success:      ui.Hex("#1a6840"),
		}
	case "xuanzhi-dimmed":
		return nativePalette{
			surface:      ui.Hex("#e3dbcb"),
			surfaceMuted: ui.Hex("#e0d8c7"),
			border:       ui.Hex("#cbc0ab"),
			text:         ui.Hex("#2f2b25"),
			textMuted:    ui.Hex("#665f53"),
			accent:       ui.Hex("#144a74"),
			accentStrong: ui.Hex("#124166"),
			accentText:   ui.Hex("#f3eee3"),
			danger:       ui.Hex("#82111f"),
			warning:      ui.Hex("#873d24"),
			success:      ui.Hex("#1a6840"),
		}
	case "canghai":
		return nativePalette{
			surface:      ui.Hex("#12202b"),
			surfaceMuted: ui.Hex("#172733"),
			border:       ui.Hex("#29404f"),
			text:         ui.Hex("#c8d4dd"),
			textMuted:    ui.Hex("#788d9f"),
			accent:       ui.Hex("#63bbd0"),
			accentStrong: ui.Hex("#76c3d6"),
			accentText:   ui.Hex("#0d1822"),
			danger:       ui.Hex("#e25737"),
			warning:      ui.Hex("#d6a01d"),
			success:      ui.Hex("#1ba784"),
		}
	case "qingci":
		return nativePalette{
			surface:      ui.Hex("#e1eae4"),
			surfaceMuted: ui.Hex("#e2ebe5"),
			border:       ui.Hex("#c7d5cc"),
			text:         ui.Hex("#2b333e"),
			textMuted:    ui.Hex("#5f6b67"),
			accent:       ui.Hex("#126e82"),
			accentStrong: ui.Hex("#106172"),
			accentText:   ui.Hex("#f2f8f4"),
			danger:       ui.Hex("#82111f"),
			warning:      ui.Hex("#b14b28"),
			success:      ui.Hex("#1a6840"),
		}
	}
	if dark {
		return nativePalette{
			surface:      ui.Oklch(0.215, 0, 0),
			surfaceMuted: ui.Oklch(0.26, 0, 0),
			border:       ui.Oklch(0.29, 0, 0),
			text:         ui.Oklch(0.96, 0, 0),
			textMuted:    ui.Oklch(0.64, 0, 0),
			accent:       ui.Oklch(0.80, 0, 0),
			accentStrong: ui.Oklch(0.91, 0, 0),
			accentText:   ui.Oklch(0.19, 0, 0),
			danger:       ui.Oklch(0.71, 0.155, 8),
			warning:      ui.Oklch(0.83, 0.12, 78),
			success:      ui.Oklch(0.79, 0.14, 162),
		}
	}
	return nativePalette{
		surface:      ui.Oklch(1, 0, 0),
		surfaceMuted: ui.Oklch(0.978, 0, 0),
		border:       ui.Oklch(0.935, 0, 0),
		text:         ui.Oklch(0.15, 0, 0),
		textMuted:    ui.Oklch(0.59, 0, 0),
		accent:       ui.Oklch(0.33, 0, 0),
		accentStrong: ui.Oklch(0.24, 0, 0),
		accentText:   ui.Oklch(1, 0, 0),
		danger:       ui.Oklch(0.53, 0.18, 10),
		warning:      ui.Oklch(0.55, 0.12, 68),
		success:      ui.Oklch(0.50, 0.12, 162),
	}
}

// colorHex formats a color for Window.SetBackgroundColor.
func colorHex(c ui.Color) string {
	return fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B)
}
