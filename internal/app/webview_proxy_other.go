//go:build !darwin

package app

// applyWebViewProxy is a no-op where the WebView has no proxy API of its
// own; pages there follow the platform's settings.
func applyWebViewProxy(cfg ProxyConfig) {}
