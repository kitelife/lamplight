package app

import "testing"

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
