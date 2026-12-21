package main

import (
	_ "embed"
	"encoding/json"
	"log"
	"runtime"
	"strings"

	"github.com/egoist/mygo"

	"lamplight/internal/app"
)

//go:embed commands.json
var commandDefinitionsJSON []byte

type commandDefinition struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Shortcut string `json:"shortcut"`
}

var commandDefinitions = loadCommands()

func loadCommands() map[string]commandDefinition {
	var list []commandDefinition
	if err := json.Unmarshal(commandDefinitionsJSON, &list); err != nil {
		log.Fatalf("lamplight: commands.json: %v", err)
	}
	out := make(map[string]commandDefinition, len(list))
	for _, def := range list {
		out[def.ID] = def
	}
	return out
}

func command(id string) commandDefinition {
	if def, ok := commandDefinitions[id]; ok {
		return def
	}
	return commandDefinition{ID: id, Label: id}
}

func commandLabel(id string) string { return command(id).Label }

func commandShortcut(id string) string { return command(id).Shortcut }

func shortcutDisplay(shortcut string) string {
	if shortcut == "" {
		return ""
	}
	parts := strings.Split(shortcut, "+")
	key := parts[len(parts)-1]
	mods := map[string]bool{}
	for _, part := range parts[:len(parts)-1] {
		mods[strings.ToLower(part)] = true
	}
	primary := mods["cmdorctrl"] || mods["commandorcontrol"] || mods["cmd"] || mods["command"]
	shift := mods["shift"]
	alt := mods["alt"] || mods["option"]
	ctrl := mods["ctrl"] || mods["control"]
	if runtime.GOOS == "darwin" {
		var out strings.Builder
		if ctrl {
			out.WriteString("⌃")
		}
		if alt {
			out.WriteString("⌥")
		}
		if shift {
			out.WriteString("⇧")
		}
		if primary {
			out.WriteString("⌘")
		}
		if len(key) == 1 {
			out.WriteString(strings.ToUpper(key))
		} else {
			out.WriteString(key)
		}
		return out.String()
	}
	names := make([]string, 0, 4)
	if primary || ctrl {
		names = append(names, "Ctrl")
	}
	if alt {
		names = append(names, "Alt")
	}
	if shift {
		names = append(names, "Shift")
	}
	if len(key) == 1 {
		names = append(names, strings.ToUpper(key))
	} else {
		names = append(names, key)
	}
	return strings.Join(names, "+")
}

func commandTip(id string) string {
	def := command(id)
	if def.Shortcut == "" {
		return def.Label
	}
	return def.Label + " (" + shortcutDisplay(def.Shortcut) + ")"
}

// broadcastCommand asks the page to run one of the shared commands.
func broadcastCommand(id string) {
	_ = app.ShellCommand.Broadcast(id)
}

// commandMenuItem is the macOS menu item for a shared command, using the
// same label and accelerator the toolbar and page define.
func commandMenuItem(id string) *mygo.MenuItem {
	return &mygo.MenuItem{
		ID:          "command:" + id,
		Label:       commandLabel(id),
		Accelerator: commandShortcut(id),
		Click: func(*mygo.MenuItem, *mygo.Window) {
			showMainWindow()
			broadcastCommand(id)
		},
	}
}
