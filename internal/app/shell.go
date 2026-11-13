package app

import (
	"errors"
	"net/url"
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
	// ShellHistory toggles the reading history column.
	ShellHistory = mygo.NewEvent[bool]("shell:history")
	// ShellSettings opens the settings dialog.
	ShellSettings = mygo.NewEvent[bool]("shell:settings")
)

var (
	shellAddressMu   sync.Mutex
	shellAddressFunc func(string)
)

// SetShellAddressHandler sets what the native title bar does with an address
// the page reports. It is called by the app's main package, not exposed to
// the page, so it never fights with what the user types in the field.
func SetShellAddressHandler(fn func(string)) {
	shellAddressMu.Lock()
	shellAddressFunc = fn
	shellAddressMu.Unlock()
}

// Shell carries the active tab's address between the page and the native
// title bar.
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

// OpenExternal opens a link from a document in the user's default browser.
func (s *Shell) OpenExternal(link string) error {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return errors.New("不支持的链接")
	}
	return mygo.Shell.OpenExternal(u.String())
}
