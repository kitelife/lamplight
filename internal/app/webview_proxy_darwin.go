//go:build darwin

package app

import (
	"log"
	"net/url"
	"strings"
	"sync"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

// A WebView follows the system's proxy by itself. An app's own proxy needs
// WKWebsiteDataStore.proxyConfigurations (macOS 14) and Network.framework's
// proxy objects; no Go binding exposes either, so this file calls the
// frameworks directly. Older systems keep following the system's proxy.

var webProxy struct {
	once sync.Once
	ok   bool

	endpointCreateHost     func(string, string) uintptr
	proxyCreateHTTPConnect func(uintptr, uintptr) uintptr
	proxyCreateSocks5      func(uintptr) uintptr
	proxySetAuth           func(uintptr, string, string)
	proxyAddExcluded       func(uintptr, string)
	tlsCreateOptions       func() uintptr
}

// loadWebProxy binds the framework functions once, on first use.
func loadWebProxy() bool {
	webProxy.once.Do(func() {
		if _, err := purego.Dlopen("/System/Library/Frameworks/WebKit.framework/WebKit", purego.RTLD_LAZY|purego.RTLD_GLOBAL); err != nil {
			log.Printf("lamplight: webview proxy: %v", err)
			return
		}
		lib, err := purego.Dlopen("/System/Library/Frameworks/Network.framework/Network", purego.RTLD_LAZY|purego.RTLD_GLOBAL)
		if err != nil {
			log.Printf("lamplight: webview proxy: %v", err)
			return
		}
		purego.RegisterLibFunc(&webProxy.endpointCreateHost, lib, "nw_endpoint_create_host")
		purego.RegisterLibFunc(&webProxy.proxyCreateHTTPConnect, lib, "nw_proxy_config_create_http_connect")
		purego.RegisterLibFunc(&webProxy.proxyCreateSocks5, lib, "nw_proxy_config_create_socksv5")
		purego.RegisterLibFunc(&webProxy.proxySetAuth, lib, "nw_proxy_config_set_username_and_password")
		purego.RegisterLibFunc(&webProxy.proxyAddExcluded, lib, "nw_proxy_config_add_excluded_domain")
		if sym, err := purego.Dlsym(lib, "nw_tls_create_options"); err == nil {
			purego.RegisterFunc(&webProxy.tlsCreateOptions, sym)
		}
		webProxy.ok = true
	})
	return webProxy.ok
}

// applyWebViewProxy points every WebView's networking at the page proxy.
// It must run on the main thread. A manual proxy that cannot be parsed
// leaves the system's settings in place.
func applyWebViewProxy(cfg ProxyConfig) {
	if !loadWebProxy() {
		return
	}
	store := objc.Send[objc.ID](objc.ID(objc.GetClass("WKWebsiteDataStore")), selector("defaultDataStore"))
	if store == 0 {
		return
	}
	// macOS 14 is where the property appeared; older systems have no say.
	if !objc.Send[bool](store, selector("respondsToSelector:"), selector("setProxyConfigurations:")) {
		return
	}

	p := normalizeProxy(cfg)
	switch p.Mode {
	case proxyNone:
		// An empty list overrides the system's proxy with no proxy at all.
		objc.Send[objc.ID](store, selector("setProxyConfigurations:"), emptyArray())
	case proxyManual:
		config := manualProxyConfig(p)
		if config == 0 {
			objc.Send[objc.ID](store, selector("setProxyConfigurations:"), objc.ID(0))
			return
		}
		objc.Send[objc.ID](store, selector("setProxyConfigurations:"), objc.Send[objc.ID](objc.ID(objc.GetClass("NSArray")), selector("arrayWithObject:"), config))
	default:
		// nil hands the question back to the system.
		objc.Send[objc.ID](store, selector("setProxyConfigurations:"), objc.ID(0))
	}
}

// manualProxyConfig builds the Network.framework proxy for p, 0 when its
// address is unusable.
func manualProxyConfig(p ProxyConfig) uintptr {
	u, err := parseProxyURL(p.URL)
	if err != nil {
		return 0
	}
	endpoint := webProxy.endpointCreateHost(u.Hostname(), proxyPort(u))
	if endpoint == 0 {
		return 0
	}
	var config uintptr
	if strings.EqualFold(u.Scheme, "socks5") {
		config = webProxy.proxyCreateSocks5(endpoint)
	} else {
		var tls uintptr
		if strings.EqualFold(u.Scheme, "https") && webProxy.tlsCreateOptions != nil {
			tls = webProxy.tlsCreateOptions()
		}
		config = webProxy.proxyCreateHTTPConnect(endpoint, tls)
	}
	if config == 0 {
		return 0
	}
	if u.User != nil {
		password, _ := u.User.Password()
		webProxy.proxySetAuth(config, u.User.Username(), password)
	}
	for _, host := range splitBypass(p.Bypass) {
		webProxy.proxyAddExcluded(config, host)
	}
	// The reader's own local assets are served from loopback: keep them
	// off the proxy even when it is the only route to the web.
	for _, host := range []string{"localhost", "127.0.0.1", "::1"} {
		webProxy.proxyAddExcluded(config, host)
	}
	return config
}

// proxyPort is the proxy's port, with the scheme's default when absent.
func proxyPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "socks5":
		return "1080"
	default:
		return "80"
	}
}

// emptyArray is an empty NSArray, which means no proxies.
func emptyArray() objc.ID {
	return objc.Send[objc.ID](objc.ID(objc.GetClass("NSArray")), selector("array"))
}

var (
	selsMu sync.Mutex
	sels   = map[string]objc.SEL{}
)

// selector returns the cached selector for name: registering one takes
// Objective-C's global lock.
func selector(name string) objc.SEL {
	selsMu.Lock()
	defer selsMu.Unlock()
	if s, ok := sels[name]; ok {
		return s
	}
	s := objc.RegisterName(name)
	sels[name] = s
	return s
}
