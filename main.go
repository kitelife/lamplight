package main

import (
	_ "embed"
	"log"
	"runtime"
	"strings"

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

// tabColumnWidth matches the .sidebar width in the page, so the address
// field's left edge lines up with the tab column's right border.
const tabColumnWidth = 220

const toolbarGap = 8

// Toolbar icons, drawn by native UI rather than as text.
var (
	historyIcon  = toolbarIcon(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`)
	settingsIcon = toolbarIcon(`<path d="M4 7h8M16 7h4M4 17h4M12 17h8"/><circle cx="14" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>`)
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

// nativeShell draws the window's title bar and hosts the reader page. The
// title bar is native UI: the traffic lights (or the window controls) sit
// over it, and its field and buttons drive the page through events.
type nativeShell struct {
	web     *mygo.WebView
	address string
}

func (s *nativeShell) view(c *ui.Context) {
	if s.web == nil || shellSvc == nil {
		return
	}
	bar := c.TitleBar()
	t := c.Theme()
	ui.Column(c).Fill().Children(func() {
		ui.Row(c).
			Height(max(bar.Height, 44)).
			Padding(0, bar.Right+12, 0, 0).
			AlignItems(ui.Center).
			Background(t.Background).
			BorderWidth(0, 0, 1, 0).
			BorderColor(t.Border).
			DragWindow().
			Children(func() {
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
				address := ui.TextInput(c, &s.address).
					Placeholder("输入网址或本地文件路径，回车打开").
					Label("文档地址").
					Grow(1)
				if address.Submitted() {
					if url := strings.TrimSpace(s.address); url != "" {
						_ = app.ShellNavigate.Broadcast(url)
					}
				}
				ui.Row(c).Gap(4).Padding(0, 0, 0, toolbarGap).Children(func() {
					if iconButton(c, historyIcon, "阅读历史", "阅读历史").Clicked() {
						_ = app.ShellHistory.Broadcast(true)
					}
					if iconButton(c, settingsIcon, "设置", "设置").Clicked() {
						_ = app.ShellSettings.Broadcast(true)
					}
				})
			})
		ui.WebView(c, s.web).Grow(1)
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
		web, err := w.NewWebView(mygo.WebViewOptions{URL: "/?nativebar=1"})
		if err != nil {
			log.Printf("lamplight: reader web view: %v", err)
		} else {
			mainShell.web = web
			mainShell.address = ""
		}
		w.OnClose(func(e *mygo.CloseEvent) {
			if quitting {
				return
			}
			e.PreventDefault()
			w.Hide()
		})
		mainWindow = w
		w.Invalidate()
	}
	mygo.App.Show()
	if mainWindow.IsMinimized() {
		mainWindow.Restore()
	}
	mainWindow.Show()
	mainWindow.Focus()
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
		if mainWindow != nil && !mainWindow.IsDestroyed() {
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
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
