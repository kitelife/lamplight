package app

import (
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/egoist/mygo/netproxy"
)

// Proxy modes for fetching web pages.
const (
	proxySystem = "system"
	proxyNone   = "none"
	proxyManual = "manual"
)

// ProxyConfig selects how page requests reach the web. The model's API
// requests follow it too when Config.ModelProxy is on.
type ProxyConfig struct {
	// Mode is "system", "none" or "manual".
	Mode string `json:"mode"`
	// URL is the proxy of manual mode: http://host:port, https:// or
	// socks5://, with user:password when the proxy asks for one.
	URL string `json:"url"`
	// Bypass lists hosts that go direct in manual mode, separated by
	// commas; "example.com" covers its subdomains too.
	Bypass string `json:"bypass"`
}

// normalizeProxy fills in a usable mode and trims the fields.
func normalizeProxy(p ProxyConfig) ProxyConfig {
	p.Mode = strings.ToLower(strings.TrimSpace(p.Mode))
	p.URL = strings.TrimSpace(p.URL)
	p.Bypass = strings.TrimSpace(p.Bypass)
	switch p.Mode {
	case proxyNone:
		p.URL = ""
		p.Bypass = ""
	case proxyManual:
	default:
		p.Mode = proxySystem
		p.URL = ""
		p.Bypass = ""
	}
	return p
}

// validateProxy rejects a manual proxy that cannot be used.
func validateProxy(p ProxyConfig) error {
	if p.Mode != proxyManual {
		return nil
	}
	_, err := parseProxyURL(p.URL)
	return err
}

// parseProxyURL parses a manual proxy URL and names its scheme as Go's
// transport does.
func parseProxyURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, errors.New("代理地址无效，请填写如 http://127.0.0.1:7890")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, errors.New("代理地址只支持 http、https 或 socks5")
	}
	// Go's transport knows socks5 only; socks5h adds remote name lookup.
	if strings.EqualFold(u.Scheme, "socks5h") {
		u.Scheme = "socks5"
	}
	return u, nil
}

// proxyKey identifies a proxy setting, for caching a client per setting.
func proxyKey(p ProxyConfig) string {
	p = normalizeProxy(p)
	return p.Mode + "|" + p.URL + "|" + p.Bypass
}

// proxyFunc returns the http.Transport's Proxy for p. A manual proxy whose
// URL no longer parses falls back to the system's, as a broken setting
// should not stop the reader from reaching the net.
func proxyFunc(p ProxyConfig) func(*http.Request) (*url.URL, error) {
	switch normalizeProxy(p).Mode {
	case proxyNone:
		return func(*http.Request) (*url.URL, error) { return nil, nil }
	case proxyManual:
		u, err := parseProxyURL(p.URL)
		if err != nil {
			break
		}
		bypass := splitBypass(p.Bypass)
		return func(req *http.Request) (*url.URL, error) {
			host := req.URL.Hostname()
			if isLoopbackHost(host) || bypassedHost(host, bypass) {
				return nil, nil
			}
			return u, nil
		}
	}
	return netproxy.Proxy
}

// proxyTransport returns a transport for p.
func proxyTransport(p ProxyConfig) *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = proxyFunc(p)
	return t
}

// splitBypass splits a bypass list into lowercase host suffixes.
func splitBypass(s string) []string {
	fields := strings.FieldsFunc(s, func(r rune) bool {
		return r == ',' || r == ';' || r == ' ' || r == '\n' || r == '\t'
	})
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		f = strings.ToLower(strings.TrimSpace(f))
		f = strings.TrimPrefix(f, "*.")
		f = strings.TrimPrefix(f, ".")
		f = strings.TrimSuffix(f, ".")
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

// bypassedHost reports whether host, or a parent domain of it, is listed.
func bypassedHost(host string, patterns []string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	for _, p := range patterns {
		if h == p || strings.HasSuffix(h, "."+p) {
			return true
		}
	}
	return false
}

// isLoopbackHost reports whether host names this machine alone; requests to
// it never go through a proxy.
func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}
