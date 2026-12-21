package app

import (
	"context"
	"strings"
	"testing"
)

func TestVisibleTextLen(t *testing.T) {
	cases := []struct {
		name string
		body string
		want int
	}{
		{"text", `<html><body><p>hello</p></body></html>`, 5},
		{"skips scripts", `<html><body><script>var x = "a long string";</script><p>hi</p></body></html>`, 2},
		{"skips styles", `<html><body><style>p { color: red; }</style><p>hi</p></body></html>`, 2},
		{"skips templates", `<html><body><template><p>hidden</p></template><p>hi</p></body></html>`, 2},
		{"skips head text", `<html><head><title>A long document title</title></head><body><p>hi</p></body></html>`, 2},
		{"empty shell", `<html><body><div id="root"></div></body></html>`, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := visibleTextLen([]byte(c.body)); got != c.want {
				t.Fatalf("visibleTextLen(%q) = %d, want %d", c.body, got, c.want)
			}
		})
	}
}

func TestNeedsRender(t *testing.T) {
	shell := `<html><head><title>An app</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>`
	if !needsRender([]byte(shell), "text/html; charset=utf-8") {
		t.Fatal("a JavaScript shell needs rendering")
	}

	article := `<html><head><title>An article</title></head><body><p>` +
		"The attention mechanism lets a model weigh each part of its input when it produces every element of its output, " +
		"which is what makes long-range dependencies practical to learn and to use in a transformer." +
		`</p></body></html>`
	if needsRender([]byte(article), "text/html") {
		t.Fatal("an article with its text in the HTML does not need rendering")
	}

	noScript := `<html><body><div id="root"></div></body></html>`
	if needsRender([]byte(noScript), "text/html") {
		t.Fatal("a page without scripts cannot render more")
	}

	if needsRender([]byte("%PDF-1.7"), "application/pdf") {
		t.Fatal("only HTML is rendered")
	}
}

func TestNeedsRenderAppShells(t *testing.T) {
	shellWithNav := `<html><head><title>App</title></head><body>
		<nav>Home Products Pricing Docs Blog About Contact Sign in Get started</nav>
		<div id="root"></div><script src="/bundle.js"></script></body></html>`
	if !needsRender([]byte(shellWithNav), "text/html") {
		t.Fatal("an SPA shell with navigation text needs rendering")
	}

	staticWithScript := `<html><head><title>Article</title></head><body><p>` +
		"An article with enough visible text in its markup does not need a browser to draw it, " +
		"even when a small script for analytics sits at the end of the page." +
		`</p><script src="/analytics.js"></script></body></html>`
	if needsRender([]byte(staticWithScript), "text/html") {
		t.Fatal("a static article with an analytics script does not need rendering")
	}

	nextData := `<html><head><title>Next</title></head><body>
		<div id="__next"><p>Loading the application, please wait a moment.</p></div>
		<script id="__NEXT_DATA__" type="application/json">{}</script>
		<script src="/_next/main.js"></script></body></html>`
	if !needsRender([]byte(nextData), "text/html") {
		t.Fatal("a Next.js shell needs rendering")
	}

	bigRoot := `<html><head><title>Long</title></head><body><div id="root"><p>` +
		strings.Repeat("This page already carries a full document of readable text inside a root container, "+
			"well beyond the short shell text a script-mounted app leaves before hydration completes. ", 8) +
		`</p></div><script src="/bundle.js"></script></body></html>`
	if needsRender([]byte(bigRoot), "text/html") {
		t.Fatal("a long document inside a root container does not need rendering")
	}

	angular := `<html><body><app-root></app-root><script src="/main.js"></script></body></html>`
	if !needsRender([]byte(angular), "text/html") {
		t.Fatal("an empty custom app root needs rendering")
	}
}

func TestRenderFailureMessage(t *testing.T) {
	if got := renderFailureMessage(context.DeadlineExceeded); !strings.Contains(got, "超时") || !strings.Contains(got, "原始内容") {
		t.Fatalf("timeout message = %q", got)
	}
	if got := renderFailureMessage(errRenderNoContent); !strings.Contains(got, "正文") || !strings.Contains(got, "原始内容") {
		t.Fatalf("no-content message = %q", got)
	}
}
