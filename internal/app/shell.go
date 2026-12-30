package app

import (
	"errors"
	"net/url"
	"path/filepath"
	"strings"
	"sync"

	"github.com/egoist/mygo"
)

// Actions the native title bar sends to the page. The page draws the tab
// column, the history column and the settings dialog; the native toolbar
// only asks for them.
var (
	// ShellNavigate opens a URL in the page's active tab.
	ShellNavigate = mygo.NewEvent[string]("shell:navigate")
	// ShellCommand runs one of the shared reader commands (commands.json):
	// newTab, closeTab, openFile, reload, reader, zoomIn/Out/Reset,
	// anthology, history, settings. The native toolbar, macOS menus and
	// keyboard shortcuts all go through the page's single dispatcher.
	ShellCommand = mygo.NewEvent[string]("shell:command")
	// ShellGuide opens the usage guide in a tab. The menu bar and the tray
	// menu ask for it; the page renders the guide it ships with.
	ShellGuide = mygo.NewEvent[bool]("shell:guide")
	// ShellFiles opens files dropped on the window. The native surface can
	// take a drop before the page sees it, so the window reports the paths
	// and the page opens them by their kind.
	ShellFiles = mygo.NewEvent[[]string]("shell:files")
)

var (
	shellAddressMu   sync.Mutex
	shellAddressFunc func(string)
	shellReaderMu    sync.Mutex
	shellReaderFunc  func(available, active bool)
	shellThemeMu     sync.Mutex
	shellThemeFunc   func(theme string, dark bool)
)

// SetShellAddressHandler sets what the native title bar does with an address
// the page reports. It is called by the app's main package, not exposed to
// the page, so it never fights with what the user types in the field.
func SetShellAddressHandler(fn func(string)) {
	shellAddressMu.Lock()
	shellAddressFunc = fn
	shellAddressMu.Unlock()
}

// SetShellReaderHandler sets what the native title bar does with the reader
// mode the page reports: whether the active tab can enter it, and whether it
// is on. It is called by the app's main package.
func SetShellReaderHandler(fn func(available, active bool)) {
	shellReaderMu.Lock()
	shellReaderFunc = fn
	shellReaderMu.Unlock()
}

// SetShellThemeHandler sets what the native title bar does when the page
// reports the reader's theme choice and the light/dark appearance it
// resolves to. It is called by the app's main package.
func SetShellThemeHandler(fn func(theme string, dark bool)) {
	shellThemeMu.Lock()
	shellThemeFunc = fn
	shellThemeMu.Unlock()
}

// Shell carries the active tab's address and reader state between the page
// and the native title bar.
type Shell struct {
	mu      sync.Mutex
	address string
}

// NewShell returns the bridge the native title bar reads.
func NewShell() *Shell { return &Shell{} }

// SetAddress is called by the page when its active tab's address changes.
func (s *Shell) SetAddress(address string) {
	// The address field lives on the main thread; keep every write there
	// and redraw the toolbar once it has the new value.
	mygo.RunOnMain(func() {
		s.mu.Lock()
		s.address = address
		s.mu.Unlock()
		shellAddressMu.Lock()
		changed := shellAddressFunc
		shellAddressMu.Unlock()
		if changed != nil {
			changed(address)
		}
	})
}

// Address is the address of the page's active tab.
func (s *Shell) Address() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.address
}

// SetReaderState is called by the page when its active tab enters, leaves or
// becomes able to enter reader mode.
func (s *Shell) SetReaderState(available, active bool) {
	mygo.RunOnMain(func() {
		shellReaderMu.Lock()
		changed := shellReaderFunc
		shellReaderMu.Unlock()
		if changed != nil {
			changed(available, active)
		}
	})
}

// SetTheme is called by the page when its theme or the light/dark appearance
// that choice resolves to changes, so the native title bar can paint from the
// same palette as the app's own surfaces.
func (s *Shell) SetTheme(theme string, dark bool) {
	theme = normalizeTheme(theme)
	mygo.RunOnMain(func() {
		shellThemeMu.Lock()
		changed := shellThemeFunc
		shellThemeMu.Unlock()
		if changed != nil {
			changed(theme, dark)
		}
	})
}

// OpenExternal opens a link with the system's default application: a web
// page in the browser, a mailto: address in the mail client.
func (s *Shell) OpenExternal(link string) error {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil {
		return errors.New("不支持的链接")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if u.Host == "" {
			return errors.New("不支持的链接")
		}
	case "mailto":
		if u.Opaque == "" {
			return errors.New("不支持的链接")
		}
	default:
		return errors.New("不支持的链接")
	}
	return mygo.Shell.OpenExternal(u.String())
}

// OpenDocument opens an open document's address with the system's default
// application: a web page in the browser, a local file with the program
// that handles its kind, as a PDF in its reader. The app's own addresses,
// such as the usage guide's, have nothing outside the app to open them.
func (s *Shell) OpenDocument(address string) error {
	address = strings.TrimSpace(address)
	if address == "" {
		return errors.New("没有打开的文档")
	}
	if strings.HasPrefix(address, "http://") || strings.HasPrefix(address, "https://") {
		return s.OpenExternal(address)
	}
	if strings.HasPrefix(address, "file://") {
		u, err := url.Parse(address)
		if err != nil {
			return errors.New("不支持的地址")
		}
		path, err := url.PathUnescape(u.Path)
		if err != nil || path == "" {
			return errors.New("不支持的地址")
		}
		return mygo.Shell.OpenPath(filepath.FromSlash(path))
	}
	// A Windows drive path has a scheme-like prefix but names a file.
	if len(address) >= 2 && address[1] == ':' {
		return mygo.Shell.OpenPath(address)
	}
	if u, err := url.Parse(address); err == nil && u.Scheme != "" {
		return errors.New("不支持的地址")
	}
	return mygo.Shell.OpenPath(address)
}
