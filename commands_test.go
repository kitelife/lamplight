package main

import (
	"runtime"
	"testing"
)

func TestCommandsLoad(t *testing.T) {
	required := map[string]string{
		"navigate":     "CmdOrCtrl+L",
		"newTab":       "CmdOrCtrl+T",
		"closeTab":     "CmdOrCtrl+W",
		"openFile":     "CmdOrCtrl+O",
		"reload":       "CmdOrCtrl+R",
		"reader":       "CmdOrCtrl+Shift+R",
		"zoomIn":       "CmdOrCtrl+=",
		"zoomOut":      "CmdOrCtrl+-",
		"zoomReset":    "CmdOrCtrl+0",
		"anthology":    "",
		"history":      "",
		"settings":     "",
		"openExternal": "",
	}
	for id, shortcut := range required {
		def, ok := commandDefinitions[id]
		if !ok {
			t.Errorf("commands.json is missing %q", id)
			continue
		}
		if def.Label == "" {
			t.Errorf("%s has no label", id)
		}
		if def.Shortcut != shortcut {
			t.Errorf("%s shortcut = %q, want %q", id, def.Shortcut, shortcut)
		}
	}
}

func TestShortcutDisplay(t *testing.T) {
	got := shortcutDisplay("CmdOrCtrl+Shift+R")
	if runtime.GOOS == "darwin" {
		if got != "⇧⌘R" {
			t.Errorf("darwin display = %q, want ⇧⌘R", got)
		}
		return
	}
	if got != "Ctrl+Shift+R" {
		t.Errorf("display = %q, want Ctrl+Shift+R", got)
	}
}
