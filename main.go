package main

import (
	_ "embed"
	"log"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/style"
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
func iconButton(icon *ui.SVG, label string, tip string) ui.Element {
	button := ui.ButtonBase().Label(label).Style(style.Padding(5), style.Radius(6)).Children(func() {
		ui.Icon(icon).Style(style.FontSize(16))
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
	web          *mygo.WebView
	webSig       *ui.Signal[*mygo.WebView]
	webEl        ui.Element
	addressInput ui.Element
	// currentTheme is the latest theme reported by the page, kept across
	// windows so a recreated window paints the right chrome at once.
	currentTheme *ui.Theme

	address         *ui.Signal[string]
	documentOpen    *ui.Signal[bool]
	readerAvailable *ui.Signal[bool]
	readerActive    *ui.Signal[bool]
	revealed        *ui.Signal[bool]
	keyboard        *ui.Signal[bool]
	fullscreen      *ui.Signal[bool]
	theme           *ui.Signal[*ui.Theme]
}

// reset clears the window-scoped state and makes fresh signals for the view
// of a newly created window.
func (s *nativeShell) reset() {
	s.web = nil
	s.webSig = ui.NewSignal[*mygo.WebView](nil)
	s.webEl = ui.Element{}
	s.addressInput = ui.Element{}
	s.address = ui.NewSignal("")
	s.documentOpen = ui.NewSignal(false)
	s.readerAvailable = ui.NewSignal(false)
	s.readerActive = ui.NewSignal(false)
	s.revealed = ui.NewSignal(false)
	s.keyboard = ui.NewSignal(false)
	s.fullscreen = ui.NewSignal(false)
	s.theme = ui.NewSignal(s.currentTheme)
}

// update applies fn to the window's signals, waking its view when one is
// shown.
func (s *nativeShell) update(fn func()) {
	if mainWindow != nil && !mainWindow.IsDestroyed() {
		mainWindow.Update(fn)
		return
	}
	fn()
}

// fullScreenEdge is the height of the strip at the top of a full-screen
// window that brings the title bar back.
const fullScreenEdge = 14

// externalOpen reports whether the active page has an address outside the
// app that can be opened in the system's default application.
func (s *nativeShell) externalOpen() bool {
	return s.documentOpen.Get() && !strings.HasPrefix(s.address.Get(), "lamplight://")
}

// buttonCount is how many action buttons sit inside the address field: the
// reader toggle and the open-external button when each applies.
func (s *nativeShell) buttonCount() int {
	n := 0
	if s.readerAvailable.Get() {
		n++
	}
	if s.externalOpen() {
		n++
	}
	return n
}

func (s *nativeShell) view() {
	c := ui.Current()
	ui.Effect(func() {
		if th := s.theme.Get(); th != nil {
			c.SetTheme(th)
		}
	})
	t := ui.Untrack(c.Theme)
	bar := c.TitleBar()
	s.windowShortcuts()
	ui.Show(func() bool {
		return s.fullscreen.Get() && s.revealed.Get() && s.keyboard.Get()
	}, func() {
		ui.Shortcut(0, ui.KeyEscape, func() { s.hideKeyboardBar() })
	})
	ui.Column().Style(style.Width(style.Fill), style.Height(style.Fill)).Children(func() {
		ui.Dynamic(func() {
			if !s.fullscreen.Get() {
				s.titleBar(bar, t, true)
			}
		})
		ui.Dynamic(func() {
			if w := s.webSig.Get(); w != nil {
				ui.WebView(w).Ref(&s.webEl).Style(style.Grow(1))
			}
		})
	})
	ui.Show(s.fullscreen, func() {
		s.autoTitleBar(bar, t)
	})
}

// windowShortcuts binds the reader's keyboard shortcuts. The native toolbar
// and the page share commands.json, so a shortcut asks the page to run the
// same command the web header uses. On macOS the app menu carries the
// accelerators; elsewhere the window shortcuts do.
func (s *nativeShell) windowShortcuts() {
	// Cmd+L brings the address field into focus, revealing the title bar
	// first when the window is full screen, as a browser's does.
	ui.Shortcut(ui.Cmd, ui.KeyL, func() {
		if s.fullscreen.Peek() {
			s.revealed.Set(true)
			s.keyboard.Set(true)
		}
		if s.addressInput.Valid() {
			s.addressInput.Focus()
		}
	})
	if runtime.GOOS == "darwin" {
		return
	}
	ui.Shortcut(ui.Cmd, ui.KeyT, func() { broadcastCommand("newTab") })
	ui.Shortcut(ui.Cmd, ui.KeyW, func() { broadcastCommand("closeTab") })
	ui.Shortcut(ui.Cmd, ui.KeyO, func() { broadcastCommand("openFile") })
	ui.Shortcut(ui.Cmd, ui.KeyR, func() { broadcastCommand("reload") })
	ui.Shortcut(ui.Cmd|ui.Shift, ui.KeyR, func() { broadcastCommand("reader") })
	ui.Shortcut(ui.Cmd, ui.KeyEqual, func() { broadcastCommand("zoomIn") })
	ui.Shortcut(ui.Cmd|ui.Shift, ui.KeyEqual, func() { broadcastCommand("zoomIn") })
	ui.Shortcut(ui.Cmd, ui.KeyMinus, func() { broadcastCommand("zoomOut") })
	ui.Shortcut(ui.Cmd, ui.Key0, func() { broadcastCommand("zoomReset") })
}

// hideTitleBar hides the full-screen title bar.
func (s *nativeShell) hideTitleBar() {
	s.revealed.Set(false)
	s.keyboard.Set(false)
}

// hideKeyboardBar hides the title bar the keyboard brought back, and gives
// the keyboard to the page, where the reader goes on.
func (s *nativeShell) hideKeyboardBar() {
	s.hideTitleBar()
	if s.webEl.Valid() {
		s.webEl.Focus()
	}
	if s.web != nil {
		s.web.Focus()
	}
}

// autoTitleBar shows the title bar of a full-screen window over the page
// while the pointer is at the top edge, fading it in and out as it comes
// and goes. Built in an Overlay, it stays out of the layout: the page keeps
// its size as the bar comes and goes, and only the strip that brings the
// bar back takes the pointer over the page.
func (s *nativeShell) autoTitleBar(bar ui.Reader[ui.TitleBar], t *ui.Theme) {
	ui.Overlay(func() {
		ui.Show(s.revealed, func() {
			hovered := ui.NewSignal(false)
			row := s.titleBar(bar, t, false).Style(
				style.Enter(style.Opacity(0)),
				style.Exit(style.Opacity(0)),
				ui.Animate(&ui.Transition{
					Animation:    ui.Animation{Duration: 120 * time.Millisecond, Ease: ui.EaseOut},
					ExitDuration: 160 * time.Millisecond,
					Opacity:      true,
				}),
			)
			// The bar stays while the pointer is on it, and while anything in
			// it has the keyboard, as the address field does while typed in.
			row.OnHover(func(in bool) {
				hovered.Set(in)
				if !in && !row.FocusWithin() {
					s.hideTitleBar()
				}
			}).OnFocusLeave(func() {
				if !hovered.Peek() {
					s.hideTitleBar()
				}
			})
		}, func() {
			ui.Row().Style(
				style.Position(style.Absolute), style.Left(0), style.Right(0), style.Top(0), style.Height(fullScreenEdge),
			).OnHover(func(in bool) {
				if in {
					s.revealed.Set(true)
					s.keyboard.Set(false)
				}
			})
		})
	})
}

// titleBar builds the row of the title bar, with the logo and the tab-sized
// column at its left, the address field, and the history and settings
// buttons. In the window it sits above the page and drags the window; in
// full screen, inLayout is false and it shows over the page at its top.
func (s *nativeShell) titleBar(bar ui.Reader[ui.TitleBar], t *ui.Theme, inLayout bool) ui.Element {
	row := ui.Row().Style(
		style.Align(style.Center),
		style.Background(style.Palette.Background),
		style.BorderColor(style.Palette.Border),
		style.BorderWidth(0, 0, 1, 0),
		style.Dynamic(func() style.Attr {
			b := bar.Get()
			return style.Of(style.Height(max(b.Height, 44)), style.Padding(0, b.Right+12, 0, 0))
		}),
	)
	if inLayout {
		row = row.DragWindow()
	} else {
		row = row.Style(style.Position(style.Absolute), style.Left(0), style.Right(0), style.Top(0))
	}
	return row.Children(func() {
		ui.Row().Style(
			style.Width(tabColumnWidth),
			style.Align(style.Center),
			style.Dynamic(func() style.Attr {
				return style.Padding(0, 0, 0, bar.Get().Left+12)
			}),
		).Children(func() {
			ui.Row().Style(style.Gap(6), style.Align(style.Center)).Children(func() {
				ui.Icon(appLogo).Style(style.FontSize(28), style.TextColor(style.Hex("#6E8B9A")))
				// 霁青: the blue of a clearing sky after rain.
				// Family names on this Mac: 京華老宋體 is
				// KingHwaOldSong, 华康宋体 the W7 cut is
				// DFPSongW7-GB, and 宋体 is Songti SC.
				ui.Text("青灯伴读").Style(
					style.Font("KingHwaOldSong, DFPSongW7-GB, Songti SC"),
					style.FontWeight(style.Bold),
					style.FontSize(20),
					style.TextColor(style.Hex("#6E8B9A")),
				)
			})
			ui.Spacer()
		})
		field := ui.Row().Style(style.Grow(1), style.Align(style.Center))
		field.Children(func() {
			address := ui.TextInput(s.address).
				Placeholder("输入网址或本地文件路径，回车打开").
				ReadOnly(s.documentOpen).
				OnSubmit(func() {
					if url := strings.TrimSpace(s.address.Peek()); url != "" {
						_ = app.ShellNavigate.Broadcast(url)
					}
					// The bar summoned to type an address steps away once it
					// has opened the page.
					if s.keyboard.Peek() {
						s.hideKeyboardBar()
					}
				})
			address.Label("文档地址")
			el := address.Style(
				style.Grow(1),
				style.Dynamic(func() style.Attr {
					n := s.buttonCount()
					if n <= 0 {
						return style.Padding(t.Space(1.5), t.Space(2.5))
					}
					// Room at the right for the buttons inside the field.
					return style.Padding(t.Space(1.5), fieldButtonsRoom(t, n), t.Space(1.5), t.Space(2.5))
				}),
			)
			s.addressInput = el
			if s.fullscreen.Peek() && s.keyboard.Peek() {
				el.AutoFocus()
			}
			ui.Show(func() bool { return s.externalOpen() }, func() {
				// The open button is the field's rightmost button.
				open := iconButton(openIcon, commandLabel("openExternal"), commandTip("openExternal")).
					Style(style.Position(style.Absolute), style.Right(t.Space(0.75)), style.Top(0), style.Bottom(0))
				open.OnClick(func() {
					if err := shellSvc.OpenDocument(s.address.Peek()); err != nil {
						log.Printf("lamplight: open document: %v", err)
					}
				})
			})
			ui.Show(s.readerAvailable, func() {
				// Reader mode stands to the left of the open button.
				reader := iconButton(readerIcon, commandLabel("reader"), commandTip("reader"))
				reader = reader.AccessSelected(s.readerActive).Style(
					style.Position(style.Absolute),
					style.Top(0),
					style.Bottom(0),
					style.Dynamic(func() style.Attr {
						right := t.Space(0.75)
						if s.externalOpen() {
							right += fieldButtonSize + t.Space(1)
						}
						if s.readerActive.Get() {
							return style.Of(style.Right(right), style.Background(style.Palette.SurfacePressed), style.TextColor(style.Palette.Accent))
						}
						return style.Right(right)
					}),
				)
				reader.OnClick(func() {
					broadcastCommand("reader")
				})
			})
		})
		ui.Row().Style(style.Gap(4), style.Padding(0, 0, 0, toolbarGap)).Children(func() {
			iconButton(anthologyIcon, commandLabel("anthology"), commandTip("anthology")).OnClick(func() {
				broadcastCommand("anthology")
			})
			iconButton(historyIcon, commandLabel("history"), commandTip("history")).OnClick(func() {
				broadcastCommand("history")
			})
			iconButton(settingsIcon, commandLabel("settings"), commandTip("settings")).OnClick(func() {
				broadcastCommand("settings")
			})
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
		mainShell.reset()
		w := mygo.NewWindow(windowOptions())
		web, err := w.NewWebView(mygo.WebViewOptions{URL: "/?nativebar=1"})
		if err != nil {
			log.Printf("lamplight: reader web view: %v", err)
		} else {
			mainShell.web = web
			mainShell.webSig.Set(web)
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
			// A dropped local file the page did not take could navigate the
			// reader to its file:// URL, replacing the app with raw source.
			// Files open through the drop handlers; keep the reader in place.
			page.OnWillNavigate(func(e *mygo.NavigateEvent) {
				if strings.HasPrefix(e.URL, "file:") {
					log.Printf("lamplight: blocked navigation to %s", e.URL)
					e.PreventDefault()
				}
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
			w.Update(func() {
				if mainShell.fullscreen == nil {
					return
				}
				mainShell.fullscreen.Set(true)
				mainShell.revealed.Set(false)
				mainShell.keyboard.Set(false)
			})
		})
		w.OnLeaveFullScreen(func() {
			w.Update(func() {
				if mainShell.fullscreen == nil {
					return
				}
				mainShell.fullscreen.Set(false)
				mainShell.revealed.Set(false)
				mainShell.keyboard.Set(false)
			})
		})
		w.OnClose(func(e *mygo.CloseEvent) {
			if quitting {
				return
			}
			e.PreventDefault()
			w.Hide()
		})
		mainWindow = w
		if mainShell.currentTheme != nil {
			_ = w.SetBackgroundColor(colorHex(mainShell.currentTheme.Background))
		}
	}
	mygo.App.Show()
	if mainWindow.IsMinimized() {
		mainWindow.Restore()
	}
	mainWindow.Show()
	mainWindow.Focus()
	mainWindow.Update(func() {
		if mainShell.fullscreen != nil {
			mainShell.fullscreen.Set(mainWindow.IsFullScreen())
		}
	})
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
		// The page reports an address only when its active tab changes: a
		// start tab has none, a document tab has one. Typing into the
		// field stays in the field, so this keeps reading the tab's state.
		mainShell.update(func() {
			if mainShell.address == nil {
				return
			}
			mainShell.address.Set(address)
			mainShell.documentOpen.Set(strings.TrimSpace(address) != "")
		})
	})
	app.SetShellReaderHandler(func(available, active bool) {
		mainShell.update(func() {
			if mainShell.readerAvailable == nil {
				return
			}
			mainShell.readerAvailable.Set(available)
			mainShell.readerActive.Set(active)
		})
	})
	app.SetShellThemeHandler(func(theme string, dark bool) {
		th := nativeTheme(theme, dark)
		mainShell.currentTheme = th
		if mainWindow != nil && !mainWindow.IsDestroyed() {
			_ = mainWindow.SetBackgroundColor(colorHex(th.Background))
			if dark {
				mainWindow.SetWindowButtonsTheme(mygo.ThemeDark)
			} else {
				mainWindow.SetWindowButtonsTheme(mygo.ThemeLight)
			}
			mainWindow.Update(func() {
				if mainShell.theme != nil {
					mainShell.theme.Set(th)
				}
			})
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
