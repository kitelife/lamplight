package app

import (
	"net/http/httptest"
	"testing"
)

func TestNormalizeProxy(t *testing.T) {
	if p := normalizeProxy(ProxyConfig{}); p.Mode != proxySystem {
		t.Fatalf("empty mode = %q, want %q", p.Mode, proxySystem)
	}
	p := normalizeProxy(ProxyConfig{Mode: " MANUAL ", URL: " http://127.0.0.1:7890 ", Bypass: " example.com "})
	if p.Mode != proxyManual || p.URL != "http://127.0.0.1:7890" || p.Bypass != "example.com" {
		t.Fatalf("normalized = %+v", p)
	}
	// The other modes carry no manual fields.
	if p := normalizeProxy(ProxyConfig{Mode: proxyNone, URL: "http://x:1", Bypass: "a.com"}); p.URL != "" || p.Bypass != "" {
		t.Fatalf("none kept manual fields: %+v", p)
	}
}

func TestNormalizeProxyList(t *testing.T) {
	// A settings file from before the list existed adopts its manual proxy.
	cfg := Config{Proxy: ProxyConfig{Mode: proxyManual, URL: "http://127.0.0.1:7890", Bypass: "example.com"}}
	normalizeProxyList(&cfg)
	if len(cfg.Proxies) != 1 || cfg.Proxies[0].URL != "http://127.0.0.1:7890" || cfg.Proxies[0].Bypass != "example.com" {
		t.Fatalf("legacy manual proxy not adopted: %+v", cfg.Proxies)
	}
	if cfg.Proxy.Mode != proxyManual || cfg.Proxy.URL != "http://127.0.0.1:7890" {
		t.Fatalf("effective proxy lost: %+v", cfg.Proxy)
	}

	// The list is the truth: the active entry mirrors into the effective
	// proxy even when the two disagree.
	cfg = Config{
		Proxy:       ProxyConfig{Mode: proxyManual, URL: "http://stale:1"},
		Proxies:     []ProxyEntry{{Name: " a ", URL: " http://a:1 "}, {Name: "b", URL: "http://b:2", Bypass: " b.com "}},
		ActiveProxy: 1,
	}
	normalizeProxyList(&cfg)
	if cfg.Proxy.URL != "http://b:2" || cfg.Proxy.Bypass != "b.com" {
		t.Fatalf("effective proxy = %+v, want the active entry", cfg.Proxy)
	}
	if cfg.Proxies[0].Name != "a" || cfg.Proxies[0].URL != "http://a:1" {
		t.Fatalf("entry not trimmed: %+v", cfg.Proxies[0])
	}

	// Entries without an address are dropped, keeping the selection on the
	// same entry; an out-of-range selection lands on the first entry.
	cfg = Config{
		Proxy:       ProxyConfig{Mode: proxyManual},
		Proxies:     []ProxyEntry{{URL: ""}, {Name: "keep", URL: "http://k:1"}},
		ActiveProxy: 1,
	}
	normalizeProxyList(&cfg)
	if len(cfg.Proxies) != 1 || cfg.Proxies[0].Name != "keep" || cfg.ActiveProxy != 0 {
		t.Fatalf("dropped entries left the list in %d entries, active %d: %+v", len(cfg.Proxies), cfg.ActiveProxy, cfg.Proxies)
	}

	// Manual mode with nothing left to point at falls back to the system's.
	cfg = Config{Proxy: ProxyConfig{Mode: proxyManual}, Proxies: []ProxyEntry{{URL: ""}}}
	normalizeProxyList(&cfg)
	if cfg.Proxy.Mode != proxySystem {
		t.Fatalf("empty list kept manual mode: %+v", cfg.Proxy)
	}

	// The other modes carry no manual fields, list or not.
	cfg = Config{
		Proxy:       ProxyConfig{Mode: proxyNone, URL: "http://x:1"},
		Proxies:     []ProxyEntry{{Name: "a", URL: "http://a:1"}},
		ActiveProxy: 5,
	}
	normalizeProxyList(&cfg)
	if cfg.Proxy.URL != "" || cfg.ActiveProxy != 0 {
		t.Fatalf("none mode kept manual state: %+v (active %d)", cfg.Proxy, cfg.ActiveProxy)
	}
}

func TestValidateProxy(t *testing.T) {
	good := []string{
		"http://127.0.0.1:7890",
		"https://proxy.example.com:8443",
		"socks5://127.0.0.1:1080",
		"socks5h://127.0.0.1:1080",
		"http://user:pass@proxy.example.com:3128",
	}
	for _, raw := range good {
		if err := validateProxy(ProxyConfig{Mode: proxyManual, URL: raw}); err != nil {
			t.Errorf("validate(%q) = %v, want nil", raw, err)
		}
	}
	bad := []string{"", "127.0.0.1:7890", "ftp://proxy:21", "http://", "socks4://127.0.0.1:1080"}
	for _, raw := range bad {
		if err := validateProxy(ProxyConfig{Mode: proxyManual, URL: raw}); err == nil {
			t.Errorf("validate(%q) = nil, want an error", raw)
		}
	}
}

func TestManualProxyTransport(t *testing.T) {
	tr := proxyTransport(ProxyConfig{Mode: proxyManual, URL: "http://127.0.0.1:7890"})
	req := httptest.NewRequest("GET", "https://example.com/article", nil)
	u, err := tr.Proxy(req)
	if err != nil {
		t.Fatal(err)
	}
	if u == nil || u.String() != "http://127.0.0.1:7890" {
		t.Fatalf("proxy = %v, want the manual one", u)
	}

	// Loopback never goes through the proxy.
	req = httptest.NewRequest("GET", "http://127.0.0.1:5173/", nil)
	if u, _ := tr.Proxy(req); u != nil {
		t.Fatalf("loopback proxied to %v", u)
	}

	// The bypass list covers a host and its subdomains.
	tr = proxyTransport(ProxyConfig{Mode: proxyManual, URL: "http://127.0.0.1:7890", Bypass: "example.com, *.internal"})
	for _, raw := range []string{"https://example.com/", "https://docs.example.com/", "https://a.b.internal/"} {
		req = httptest.NewRequest("GET", raw, nil)
		if u, _ := tr.Proxy(req); u != nil {
			t.Fatalf("%s proxied to %v, want direct", raw, u)
		}
	}
	req = httptest.NewRequest("GET", "https://example.org/", nil)
	if u, _ := tr.Proxy(req); u == nil {
		t.Fatal("example.org should be proxied")
	}
}

func TestNoProxyTransport(t *testing.T) {
	tr := proxyTransport(ProxyConfig{Mode: proxyNone})
	req := httptest.NewRequest("GET", "https://example.com/article", nil)
	if u, err := tr.Proxy(req); err != nil || u != nil {
		t.Fatalf("none mode should go direct, got proxy %v, err %v", u, err)
	}
}

func TestProxyKey(t *testing.T) {
	a := proxyKey(ProxyConfig{Mode: proxyManual, URL: "http://127.0.0.1:7890"})
	b := proxyKey(ProxyConfig{Mode: proxyManual, URL: "http://127.0.0.1:1080"})
	if a == b {
		t.Fatal("different proxies share a key")
	}
	if proxyKey(ProxyConfig{}) != proxyKey(ProxyConfig{Mode: proxySystem}) {
		t.Fatal("empty and system modes should share a key")
	}
}
