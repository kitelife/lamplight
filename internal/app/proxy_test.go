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
