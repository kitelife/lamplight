package main

import (
	_ "embed"
	"log"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"lamplight/internal/app"
)

//go:embed resources/tray.png
var trayIcon []byte

var (
	mainWindow *mygo.Window
	appTray    *mygo.Tray
	quitting   bool
	started    bool
	shellSvc   *app.Shell
	mainShell  = &nativeShell{}
)

// recoveryMu guards lastRecovery: a page that takes its web content process
// down on every load must not turn into a reload loop.
var (
	recoveryMu   sync.Mutex
	lastRecovery time.Time
)

// recoveryInterval is how soon a second crash may reload again. A process
// that dies again inside it is left to the reader, who can close and reopen
// the window, rather than reloading forever.
const recoveryInterval = 10 * time.Second

// reloadAfterCrash brings the page back after its web content process
// crashed or was killed. The process takes the whole page with it — the
// window shows its background color, which reads as a white screen — and
// only a reload recreates it; the page then restores the last session.
func reloadAfterCrash(page *mygo.Page) {
	recoveryMu.Lock()
	defer recoveryMu.Unlock()
	now := time.Now()
	if now.Sub(lastRecovery) < recoveryInterval {
		log.Printf("lamplight: page lost again within %s; not reloading", recoveryInterval)
		return
	}
	lastRecovery = now
	log.Printf("lamplight: reloading the page after a crash")
	page.Reload()
}

// tabColumnWidth matches the .sidebar width in the page, so the address
// field's left edge lines up with the tab column's right border.
const tabColumnWidth = 220

const toolbarGap = 8

// Toolbar icons, drawn by native UI rather than as text.
var (
	anthologyIcon = toolbarIcon(`<path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"/>`)
	historyIcon   = toolbarIcon(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`)
	settingsIcon  = toolbarIcon(`<path d="M4 7h8M16 7h4M4 17h4M12 17h8"/><circle cx="14" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>`)
	openIcon      = toolbarIcon(`<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"/>`)
	readerIcon    = toolbarIcon(`<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>`)
	// appLogo is the mark beside the title: the app icon's lamp and book
	// without its dark tile, so it stays legible in the title bar rather
	// than reading as a black square.
	appLogo = ui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
		<circle cx="16" cy="2.6" r="1.5" fill="none" stroke="#6E8B9A" stroke-width="1.2"/>
		<path d="M16 4.1v2" stroke="#6E8B9A" stroke-width="1.6" stroke-linecap="round"/>
		<rect x="11.5" y="6.2" width="9" height="2.4" rx="1.2" fill="#6E8B9A"/>
		<path d="M10 8.6h12l-1.3 8.4a5.5 5.5 0 0 1-9.4 0z" fill="#D7E7E8" stroke="#6E8B9A" stroke-width="1" stroke-linejoin="round"/>
		<path d="M16 10.9c1.7 2.4 2.7 3.9 2.7 5.3a2.7 2.7 0 0 1-5.4 0c0-1.4 1-2.9 2.7-5.3z" fill="#E8C07A"/>
		<rect x="11.5" y="19.2" width="9" height="1.8" rx=".9" fill="#6E8B9A"/>
		<path d="M3.5 22.7q6.2-2.4 12.5 1v6q-6.3-3.4-12.5-1z" fill="#EFF6F5" stroke="#6E8B9A" stroke-width=".9" stroke-linejoin="round"/>
		<path d="M28.5 22.7q-6.2-2.4-12.5 1v6q6.3-3.4 12.5-1z" fill="#E3F0EF" stroke="#6E8B9A" stroke-width=".9" stroke-linejoin="round"/>
		<path d="M16 23.7v6" stroke="#6E8B9A" stroke-width=".9"/>
	</svg>`))
)

func toolbarIcon(shapes string) *ui.SVG {
	return ui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">` + shapes + `</svg>`))
}

// iconButton is a compact native button showing only icon, with label and
// tooltip for people and assistive technology that need the words.
func iconButton(c *ui.Context, icon *ui.SVG, label string, tip string) ui.Element {
	button := ui.ButtonBase(c).Label(label).Padding(5).Radius(c.Theme().Radius).Children(func() {
		ui.Icon(c, icon).FontSize(16)
	})
	button.Tooltip(tip)
	return button
}

// fieldButtonSize is the room one of the address field's icon buttons takes:
// the icon plus its padding.
const fieldButtonSize = 26

// fieldButtonsRoom is the room the address field leaves at its right for n
// icon buttons, so its text never runs under them.
func fieldButtonsRoom(t *ui.Theme, n int) float32 {
	if n <= 0 {
		return 0
	}
	return t.Space(0.75) + float32(n)*fieldButtonSize + float32(n-1)*t.Space(1) + t.Space(2)
}

// nativeShell draws the window's title bar and hosts the reader page. The
// title bar is native UI: the traffic lights (or the window controls) sit
// over it, and its field and buttons drive the page through events.
type nativeShell struct {
	web     *mygo.WebView
	address string
	// documentOpen is whether the active tab holds a document, as the page
	// last reported: the address field then shows its address and takes no
	// typing, and offers to open it with the system's own application.
	documentOpen bool
	// readerAvailable is whether the active tab is an HTML page reader mode
	// can lay out; readerActive is whether it is in that mode.
	readerAvailable bool
	readerActive    bool
	// revealed is whether the title bar shows in full screen, where it
	// hides until the pointer reaches the top of the window.
	revealed bool
	// keyboard is whether the keyboard brought the bar back, as Cmd+L
	// does: it stays then until Escape, a press on the page, or a submit,
	// rather than going as the pointer leaves it.
	keyboard bool
	// focusField asks the next frame to put the keyboard in the address
	// field; focusPage gives it back to the page after the bar goes.
	focusField bool
	focusPage  bool
	// theme is the native UI theme matching the page's current theme, nil
	// until the page reports its choice; the system appearance fills in.
	theme *ui.Theme
}

// fullScreenEdge is the height of the strip at the top of a full-screen
// window that brings the title bar back.
const fullScreenEdge = 14

// fullScreen reports whether the window is in full screen. The page keeps
// its room then: the bar shows over it, rather than above it.
func (s *nativeShell) fullScreen() bool {
	return mainWindow != nil && !mainWindow.IsDestroyed() && mainWindow.IsFullScreen()
}

// invalidateWindow redraws the window's native UI.
func invalidateWindow() {
	if mainWindow != nil && !mainWindow.IsDestroyed() {
		mainWindow.Invalidate()
	}
}

func (s *nativeShell) view(c *ui.Context) {
	if s.web == nil || shellSvc == nil {
		return
	}
	if s.theme != nil {
		c.SetTheme(s.theme)
	}
	bar := c.TitleBar()
	t := c.Theme()
	full := s.fullScreen()
	s.windowShortcuts(c, full)
	ui.Column(c).Fill().Children(func() {
		if !full {
			s.titleBar(c, bar, t, true)
		}
		web := ui.WebView(c, s.web).Grow(1)
		if s.focusPage {
			web.Focus()
			s.web.Focus()
			s.focusPage = false
		}
	})
	if full {
		s.autoTitleBar(c, bar, t)
	}
}

// windowShortcuts binds the reader's keyboard shortcuts. The native toolbar
// and the page share commands.json, so a shortcut asks the page to run the
// same command the web header uses. On macOS the app menu carries the
// accelerators; elsewhere the window shortcuts do.
func (s *nativeShell) windowShortcuts(c *ui.Context, full bool) {
	// Cmd+L brings the address field into focus, revealing the title bar
	// first when the window is full screen, as a browser's does.
	c.OnWindowShortcut(ui.Cmd, ui.KeyL, func() {
		if full {
			s.revealed = true
			s.keyboard = true
		}
		s.focusField = true
		invalidateWindow()
	})
	if full && s.revealed && s.keyboard {
		c.OnWindowShortcut(0, ui.KeyEscape, func() { s.hideKeyboardBar() })
	}
	if runtime.GOOS == "darwin" {
		return
	}
	c.OnWindowShortcut(ui.Cmd, ui.KeyT, func() { broadcastCommand("newTab") })
	c.OnWindowShortcut(ui.Cmd, ui.KeyW, func() { broadcastCommand("closeTab") })
	c.OnWindowShortcut(ui.Cmd, ui.KeyO, func() { broadcastCommand("openFile") })
	c.OnWindowShortcut(ui.Cmd, ui.KeyR, func() { broadcastCommand("reload") })
	c.OnWindowShortcut(ui.Cmd|ui.Shift, ui.KeyR, func() { broadcastCommand("reader") })
	c.OnWindowShortcut(ui.Cmd, ui.KeyEqual, func() { broadcastCommand("zoomIn") })
	c.OnWindowShortcut(ui.Cmd|ui.Shift, ui.KeyEqual, func() { broadcastCommand("zoomIn") })
	c.OnWindowShortcut(ui.Cmd, ui.KeyMinus, func() { broadcastCommand("zoomOut") })
	c.OnWindowShortcut(ui.Cmd, ui.Key0, func() { broadcastCommand("zoomReset") })
}

// hideKeyboardBar hides the title bar the keyboard brought back, and gives
// the keyboard to the page, where the reader goes on.
func (s *nativeShell) hideKeyboardBar() {
	s.revealed = false
	s.keyboard = false
	s.focusPage = true
	invalidateWindow()
}

// autoTitleBar shows the title bar of a full-screen window over the page
// while the pointer is at the top edge, fading it in and out as it comes
// and goes. Built in an Overlay, it stays out of the layout: the page keeps
// its size as the bar comes and goes, and only the strip that brings the
// bar back takes the pointer over the page.
func (s *nativeShell) autoTitleBar(c *ui.Context, bar ui.TitleBar, t *ui.Theme) {
	ui.Overlay(c, func() {
		if !s.revealed {
			edge := ui.Row(c).Absolute().Left(0).Right(0).Top(0).Height(fullScreenEdge)
			if edge.Hovered() {
				s.revealed = true
				s.keyboard = false
				c.Invalidate()
			}
			return
		}
		// The bar stays while the pointer is on it, and while anything in
		// it has the keyboard, as the address field does while typed in.
		row := s.titleBar(c, bar, t, false).Transition(ui.ElementTransition{
			Duration:     120 * time.Millisecond,
			ExitDuration: 160 * time.Millisecond,
			Enter:        &ui.Motion{Opacity: 0},
			Exit:         &ui.Motion{Opacity: 0},
		})
		if !row.Hovered() && !row.FocusWithin() {
			s.revealed = false
			s.keyboard = false
			c.Invalidate()
		}
	})
}

// titleBar builds the row of the title bar, with the logo and the tab-sized
// column at its left, the address field, and the history and settings
// buttons. In the window it sits above the page and drags the window; in
// full screen, inLayout is false and it shows over the page at its top.
func (s *nativeShell) titleBar(c *ui.Context, bar ui.TitleBar, t *ui.Theme, inLayout bool) ui.Element {
	row := ui.Row(c).
		Height(max(bar.Height, 44)).
		Padding(0, bar.Right+12, 0, 0).
		AlignItems(ui.Center).
		Background(t.Background).
		BorderWidth(0, 0, 1, 0).
		BorderColor(t.Border)
	if inLayout {
		row = row.DragWindow()
	} else {
		row = row.Absolute().Left(0).Right(0).Top(0)
	}
	return row.Children(func() {
		ui.Row(c).
			Width(tabColumnWidth).
			Padding(0, 0, 0, bar.Left+12).
			AlignItems(ui.Center).
			Children(func() {
				ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
					ui.Icon(c, appLogo).FontSize(28).TextColor(ui.Hex("#6E8B9A"))
					// 霁青: the blue of a clearing sky after rain.
					// Family names on this Mac: 京華老宋體 is
					// KingHwaOldSong, 华康宋体 the W7 cut is
					// DFPSongW7-GB, and 宋体 is Songti SC.
					ui.Text(c, "青灯伴读").
						Font("KingHwaOldSong, DFPSongW7-GB, Songti SC").
						Bold().
						FontSize(20).
						TextColor(ui.Hex("#6E8B9A"))
				})
				ui.Spacer(c)
			})
		// The app's own pages, as the usage guide, have no file or site
		// outside the app to open them with.
		external := s.documentOpen && !strings.HasPrefix(s.address, "lamplight://")
		buttons := 0
		if s.readerAvailable {
			buttons++
		}
		if external {
			buttons++
		}
		field := ui.Row(c).Grow(1).AlignItems(ui.Center)
		field.Children(func() {
			address := ui.TextInput(c, &s.address).
				Placeholder("输入网址或本地文件路径，回车打开").
				Label("文档地址").
				Grow(1).
				ReadOnly(s.documentOpen)
			if buttons > 0 {
				// Room at the right for the buttons inside the field.
				address.Padding(t.Space(1.5), fieldButtonsRoom(t, buttons), t.Space(1.5), t.Space(2.5))
			}
			if s.focusField {
				address.Focus()
				s.focusField = false
			}
			if address.Submitted() {
				if url := strings.TrimSpace(s.address); url != "" {
					_ = app.ShellNavigate.Broadcast(url)
				}
				// The bar summoned to type an address steps away once it
				// has opened the page.
				if s.keyboard {
					s.hideKeyboardBar()
				}
			}
			right := t.Space(0.75)
			if external {
				// The open button is the field's rightmost button.
				open := iconButton(c, openIcon, commandLabel("openExternal"), commandTip("openExternal")).
					Absolute().Right(right).Top(0).Bottom(0)
				if open.Clicked() {
					if err := shellSvc.OpenDocument(s.address); err != nil {
						log.Printf("lamplight: open document: %v", err)
					}
				}
				right += fieldButtonSize + t.Space(1)
			}
			if s.readerAvailable {
				// Reader mode stands to the left of the open button.
				reader := iconButton(c, readerIcon, commandLabel("reader"), commandTip("reader"))
				if s.readerActive {
					reader = reader.Background(t.SurfacePressed).TextColor(t.Accent)
				}
				reader = reader.AccessSelected(s.readerActive).Absolute().Right(right).Top(0).Bottom(0)
				if reader.Clicked() {
					broadcastCommand("reader")
				}
			}
		})
		ui.Row(c).Gap(4).Padding(0, 0, 0, toolbarGap).Children(func() {
			if iconButton(c, anthologyIcon, commandLabel("anthology"), commandTip("anthology")).Clicked() {
				broadcastCommand("anthology")
			}
			if iconButton(c, historyIcon, commandLabel("history"), commandTip("history")).Clicked() {
				broadcastCommand("history")
			}
			if iconButton(c, settingsIcon, commandLabel("settings"), commandTip("settings")).Clicked() {
				broadcastCommand("settings")
			}
		})
	})
}

func windowOptions() mygo.WindowOptions {
	return mygo.WindowOptions{
		Title:           "青灯伴读",
		Width:           1200,
		Height:          800,
		MinWidth:        640,
		MinHeight:       480,
		BackgroundColor: "light-dark(#f6f7f9, #101216)",
		StateKey:        "main",
		TitleBarStyle:   mygo.TitleBarHidden,
		TitleBarHeight:  44,
		// The view draws before the first frame; show once the web view
		// exists, so the window never flashes an empty title bar.
		Hidden:  true,
		Content: ui.View(mainShell.view),
	}
}

// showMainWindow brings the reader back, after the user closed it. The
// window is hidden rather than destroyed on close, so its tabs, scroll
// positions and results come back as they were. All callers are
// main-thread callbacks (the tray icon and Dock activation).
func showMainWindow() {
	if mainWindow == nil || mainWindow.IsDestroyed() {
		w := mygo.NewWindow(windowOptions())
		mainShell.web = nil
		mainShell.revealed = false
		mainShell.keyboard = false
		mainShell.focusField = false
		mainShell.focusPage = false
		web, err := w.NewWebView(mygo.WebViewOptions{URL: "/?nativebar=1"})
		if err != nil {
			log.Printf("lamplight: reader web view: %v", err)
		} else {
			mainShell.web = web
			mainShell.address = ""
			mainShell.documentOpen = false
			mainShell.readerAvailable = false
			mainShell.readerActive = false
			// A web content process that crashes (a heavy page, memory
			// pressure) leaves the window blank while the native title bar
			// keeps painting. Nothing in the page can recover from that, so
			// the shell reloads it here; the page restores its session.
			page := web.Page()
			page.OnRenderProcessGone(func(reason string) {
				log.Printf("lamplight: web content process gone: %s", reason)
				if !quitting && !web.IsDestroyed() {
					reloadAfterCrash(page)
				}
			})
			page.OnDidFailLoad(func(loadErr *mygo.LoadError) {
				// The frontend is embedded, so this is rare: an engine that
				// refused the page, or a reload that raced a dying process.
				log.Printf("lamplight: page load failed: %v", loadErr)
			})
			// The web view's Reload item would reload the app's own page and
			// lose the reading session. A reload here retries the active
			// tab's document instead; fetching is the page's job.
			page.OnContextMenu(func(e *mygo.ContextMenuEvent) {
				if item := e.Menu.ItemByID(mygo.ContextMenuReload); item != nil {
					item.Click = func(*mygo.MenuItem, *mygo.Window) {
						broadcastCommand("reload")
					}
				}
			})
		}
		// A file dropped anywhere on the window opens in the reader. The
		// native surface may take the drop before the page does, so its
		// paths come through here and the page hears them as an event.
		w.OnFileDrop(func(e *mygo.FileDropEvent) {
			if len(e.Paths) > 0 {
				_ = app.ShellFiles.Broadcast(e.Paths)
			}
		})
		// The title bar hides when the window fills the screen, and comes
		// back when the pointer reaches the top edge or Cmd+L asks.
		w.OnEnterFullScreen(func() {
			mainShell.revealed = false
			mainShell.keyboard = false
			mainShell.focusField = false
			w.Invalidate()
		})
		w.OnLeaveFullScreen(func() {
			mainShell.revealed = false
			mainShell.keyboard = false
			w.Invalidate()
		})
		w.OnClose(func(e *mygo.CloseEvent) {
			if quitting {
				return
			}
			e.PreventDefault()
			w.Hide()
		})
		mainWindow = w
		if mainShell.theme != nil {
			_ = w.SetBackgroundColor(colorHex(mainShell.theme.Background))
		}
		w.Invalidate()
	}
	mygo.App.Show()
	if mainWindow.IsMinimized() {
		mainWindow.Restore()
	}
	mainWindow.Show()
	mainWindow.Focus()
}

// showGuide brings the reader forward and asks the page to open the usage
// guide in a tab. The guide itself ships with the page (USAGE.md), so it
// stays in step with the app.
func showGuide() {
	showMainWindow()
	_ = app.ShellGuide.Broadcast(true)
}

// setUpAppMenu installs the application menu, with the reader's commands in
// File and View beside the standard roles. The items share commands.json
// with the toolbar, so labels and accelerators stay in step. Elsewhere the
// tray menu holds the usage guide and Linux and Windows keep their windows
// free of a menu bar.
func setUpAppMenu() {
	if runtime.GOOS != "darwin" {
		return
	}
	mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
		{Role: mygo.RoleAppMenu},
		{
			Label: "文件",
			Submenu: []*mygo.MenuItem{
				commandMenuItem("newTab"),
				commandMenuItem("closeTab"),
				mygo.Separator(),
				commandMenuItem("openFile"),
				mygo.Separator(),
				// Closing a tab is Cmd+W; the window keeps Shift to hide it.
				{Role: mygo.RoleClose, Label: "隐藏窗口", Accelerator: "CmdOrCtrl+Shift+W"},
			},
		},
		{Role: mygo.RoleEditMenu},
		{
			Label: "显示",
			Submenu: []*mygo.MenuItem{
				commandMenuItem("reader"),
				commandMenuItem("reload"),
				mygo.Separator(),
				commandMenuItem("zoomIn"),
				commandMenuItem("zoomOut"),
				commandMenuItem("zoomReset"),
				mygo.Separator(),
				{Role: mygo.RoleToggleFullScreen},
				{Role: mygo.RoleToggleDevTools},
			},
		},
		{Role: mygo.RoleWindowMenu},
		{
			Role: mygo.RoleHelp,
			Submenu: []*mygo.MenuItem{
				{Label: "使用指南", Click: func(*mygo.MenuItem, *mygo.Window) { showGuide() }},
			},
		},
	}))
}

// setUpTray adds the menu bar icon. A left click opens the window; the
// context menu, on a right click, offers the same and Quit.
func setUpTray() {
	tray, err := mygo.NewTray(mygo.TrayOptions{
		ID:             "main",
		Icon:           trayIcon,
		IconIsTemplate: true,
		ToolTip:        "青灯伴读",
	})
	if err != nil {
		log.Printf("lamplight: menu bar icon: %v", err)
		return
	}
	appTray = tray

	menu := mygo.NewMenu([]*mygo.MenuItem{
		{Label: "显示青灯伴读", Click: func(*mygo.MenuItem, *mygo.Window) { showMainWindow() }},
		{Label: "使用指南", Click: func(*mygo.MenuItem, *mygo.Window) { showGuide() }},
		mygo.Separator(),
		{Role: mygo.RoleQuit},
	})
	if runtime.GOOS == "linux" {
		// Linux panels open a tray's menu; the menu carries the window.
		tray.SetMenu(menu)
	} else {
		// A TrayOptions.Menu would consume the primary click, which must
		// bring the window forward. Install the menu for the right-click
		// popup only.
		tray.OnClick(showMainWindow)
		tray.OnRightClick(func() {
			tray.SetMenu(menu)
			defer tray.SetMenu(nil)
			tray.PopUpMenu()
		})
	}

	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		tray.Destroy()
		appTray = nil
	})
}

func main() {
	docs, llm, settings, session, fonts := app.New()
	shellSvc = app.NewShell()
	mygo.Bind(docs)
	mygo.Bind(llm)
	mygo.Bind(settings)
	mygo.Bind(session)
	mygo.Bind(fonts)
	mygo.Bind(shellSvc)
	app.SetShellAddressHandler(func(address string) {
		mainShell.address = address
		// The page reports an address only when its active tab changes: a
		// start tab has none, a document tab has one. Typing into the
		// field stays in the field, so this keeps reading the tab's state.
		mainShell.documentOpen = strings.TrimSpace(address) != ""
		if mainWindow != nil && !mainWindow.IsDestroyed() {
			mainWindow.Invalidate()
		}
	})
	app.SetShellReaderHandler(func(available, active bool) {
		mainShell.readerAvailable = available
		mainShell.readerActive = active
		if mainWindow != nil && !mainWindow.IsDestroyed() {
			mainWindow.Invalidate()
		}
	})
	app.SetShellThemeHandler(func(theme string, dark bool) {
		mainShell.theme = nativeTheme(theme, dark)
		if mainWindow != nil && !mainWindow.IsDestroyed() {
			_ = mainWindow.SetBackgroundColor(colorHex(mainShell.theme.Background))
			if dark {
				mainWindow.SetWindowButtonsTheme(mygo.ThemeDark)
			} else {
				mainWindow.SetWindowButtonsTheme(mygo.ThemeLight)
			}
			mainWindow.Invalidate()
		}
	})

	// Closing the window leaves the app in the Dock and the menu bar.
	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) { quitting = true })
	mygo.App.OnWindowAllClosed(func() {})
	mygo.App.OnActivate(func(hasVisibleWindows bool) {
		if started && !hasVisibleWindows {
			showMainWindow()
		}
	})

	mygo.App.WhenReady(func() {
		// The WebView follows the system's proxy unless told otherwise; do
		// it before the first page loads.
		settings.ApplyProxy()
		started = true
		showMainWindow()
		setUpTray()
		setUpAppMenu()
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
