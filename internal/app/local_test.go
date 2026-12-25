package app

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalAssetsServesDirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "page.html"), []byte("<h1>hi</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "style.css"), []byte("body { color: red }"), 0o644); err != nil {
		t.Fatal(err)
	}

	assets := newLocalAssets()
	pageURL, err := assets.registerScoped(dir, "page.html", map[string]bool{"page.html": true, "style.css": true})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(pageURL, "http://127.0.0.1:") {
		t.Fatalf("page URL = %q, want a loopback URL", pageURL)
	}

	if got := getBody(t, pageURL); got != "<h1>hi</h1>" {
		t.Fatalf("page body = %q", got)
	}
	if got := getBody(t, strings.TrimSuffix(pageURL, "page.html")+"style.css"); got != "body { color: red }" {
		t.Fatalf("style body = %q", got)
	}

	// Directories are not listed.
	resp, err := http.Get(strings.TrimSuffix(pageURL, "page.html"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("directory request = HTTP %d, want 404", resp.StatusCode)
	}
}

func TestLocalAssetsSeparatesDirectories(t *testing.T) {
	one, two := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(one, "a.html"), []byte("one"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(two, "b.html"), []byte("two"), 0o644); err != nil {
		t.Fatal(err)
	}

	assets := newLocalAssets()
	aURL, err := assets.registerScoped(one, "a.html", map[string]bool{"a.html": true})
	if err != nil {
		t.Fatal(err)
	}
	bURL, err := assets.registerScoped(two, "b.html", map[string]bool{"b.html": true})
	if err != nil {
		t.Fatal(err)
	}
	if aURL == bURL {
		t.Fatal("two directories got the same URL")
	}
	// The second directory is not reachable through the first prefix.
	crossURL := strings.TrimSuffix(aURL, "a.html") + "b.html"
	resp, err := http.Get(crossURL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-directory request = HTTP %d, want 404", resp.StatusCode)
	}
}

func TestReadHTMLRejectsOtherFiles(t *testing.T) {
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}}
	if _, err := docs.ReadHTML(context.Background(), "/tmp/notes.txt"); err == nil {
		t.Fatal("a non-HTML file was accepted")
	}
	if _, err := docs.ReadHTML(context.Background(), "relative.html"); err == nil {
		t.Fatal("a relative path was accepted")
	}
}

func TestReadHTMLServesAssets(t *testing.T) {
	dir := t.TempDir()
	page := filepath.Join(dir, "page.html")
	if err := os.WriteFile(page, []byte("<h1>Local</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}}
	doc, err := docs.ReadHTML(context.Background(), page)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Title != "" || !strings.Contains(doc.HTML, "Local") {
		t.Fatalf("doc = %+v", doc)
	}
	if got := getBody(t, doc.URL); got != "<h1>Local</h1>" {
		t.Fatalf("served page = %q", got)
	}
}

func getBody(t *testing.T, url string) string {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s = HTTP %d", url, resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func TestLocalAssetsServesRegisteredFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "book.pdf")
	body := "%PDF-1.4\n" + strings.Repeat("x", 4096)
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	assets := newLocalAssets()
	fileURL, err := assets.registerFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(fileURL, "http://127.0.0.1:") {
		t.Fatalf("file URL = %q, want a loopback URL", fileURL)
	}
	if got := getBody(t, fileURL); got != body {
		t.Fatalf("file body = %q", got)
	}

	// Range requests are what let pdf.js stream a large document.
	req, err := http.NewRequest(http.MethodGet, fileURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=0-7")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("range request = HTTP %d, want 206", resp.StatusCode)
	}

	// Other files in the same directory are not reachable through this prefix.
	sibling := strings.TrimSuffix(fileURL, "book.pdf") + "secret.txt"
	other, err := http.Get(sibling)
	if err != nil {
		t.Fatal(err)
	}
	other.Body.Close()
	if other.StatusCode != http.StatusNotFound {
		t.Fatalf("sibling request = HTTP %d, want 404", other.StatusCode)
	}
}

func TestLocalPageOnlyServesReferencedAssets(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"page.html":        `<link rel="stylesheet" href="style.css"><img src="images/logo.png"><p>hello</p>`,
		"style.css":        `@font-face { src: url("fonts/face.woff2"); } body { background: url(images/bg.png); }`,
		"images/logo.png":  "logo",
		"images/bg.png":    "bg",
		"fonts/face.woff2": "font",
		"secret.txt":       "do not leak",
		".env":             "TOKEN=secret",
	}
	for name, body := range files {
		full := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// A symlink inside the directory must not make an outside file reachable.
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "link.txt")); err != nil {
		t.Fatal(err)
	}
	page := filepath.Join(dir, "page.html")
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}}
	doc, err := docs.ReadHTML(context.Background(), page)
	if err != nil {
		t.Fatal(err)
	}
	base := strings.TrimSuffix(doc.URL, "page.html")
	for _, name := range []string{"style.css", "images/logo.png", "images/bg.png", "fonts/face.woff2"} {
		if got := getBody(t, base+name); got == "" {
			t.Fatalf("referenced asset %s is empty", name)
		}
	}
	for _, name := range []string{"secret.txt", ".env", "link.txt", "../outside.txt"} {
		resp, err := http.Get(base + name)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s = HTTP %d, want 404", name, resp.StatusCode)
		}
	}
}

func TestLocalAssetsAllRefusesSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "page.html"), []byte("<h1>ok</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "leak.txt")); err != nil {
		t.Fatal(err)
	}
	assets := newLocalAssets()
	pageURL, err := assets.registerAll(root, "page.html")
	if err != nil {
		t.Fatal(err)
	}
	if got := getBody(t, pageURL); got != "<h1>ok</h1>" {
		t.Fatalf("page = %q", got)
	}
	resp, err := http.Get(strings.TrimSuffix(pageURL, "page.html") + "leak.txt")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("symlink escape = HTTP %d, want 404", resp.StatusCode)
	}
}

func TestMarkdownOnlyServesReferencedImages(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "note.md"), []byte("![pic](pic.png)\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"pic.png", "secret.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("file-"+name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	docs := &Docs{local: newLocalAssets(), cacheDir: t.TempDir()}
	doc, err := docs.ReadMarkdown(context.Background(), filepath.Join(dir, "note.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := strings.TrimSuffix(doc.URL, "note.md")
	if got := getBody(t, base+"pic.png"); got != "file-pic.png" {
		t.Fatalf("pic = %q", got)
	}
	resp, err := http.Get(base + "secret.txt")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unreferenced file = HTTP %d, want 404", resp.StatusCode)
	}
}

func TestReadHTMLReportsProgressStages(t *testing.T) {
	dir := t.TempDir()
	page := filepath.Join(dir, "app.html")
	shell := `<html><head><title>App</title></head><body>
		<nav>Home Products Pricing Docs Blog About Contact Sign in Get started</nav>
		<div id="root"></div><script src="app.js"></script></body></html>`
	if err := os.WriteFile(page, []byte(shell), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "app.js"), []byte("console.log('app')"), 0o644); err != nil {
		t.Fatal(err)
	}
	docs := &Docs{
		local:  newLocalAssets(),
		render: &fakeRenderer{results: []FetchedDoc{{HTML: "<p>Built</p>", Format: formatHTML, Title: "Built"}}},
	}

	var stages []string
	doc, err := docs.readHTML(context.Background(), page, func(stage string) {
		stages = append(stages, stage)
	})
	if err != nil {
		t.Fatal(err)
	}
	if doc.Title != "Built" {
		t.Fatalf("title = %q, want the rendered page", doc.Title)
	}
	if got := strings.Join(stages, ","); got != "fetch,render" {
		t.Fatalf("progress stages = %q, want fetch,render", got)
	}
}

func TestReadHTMLReportsRenderFailure(t *testing.T) {
	dir := t.TempDir()
	page := filepath.Join(dir, "app.html")
	shell := `<html><head><title>App</title></head><body>
		<nav>Home Products Pricing Docs Blog About Contact Sign in Get started</nav>
		<div id="root"></div><script src="app.js"></script></body></html>`
	if err := os.WriteFile(page, []byte(shell), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "app.js"), []byte("console.log('app')"), 0o644); err != nil {
		t.Fatal(err)
	}
	docs := &Docs{local: newLocalAssets(), render: &fakeRenderer{err: errRenderNoContent}}
	doc, err := docs.ReadHTML(context.Background(), page)
	if err != nil {
		t.Fatalf("ReadHTML returned error %v, want the raw shell with RenderError", err)
	}
	if doc.RenderError == "" || !strings.Contains(doc.RenderError, "原始内容") {
		t.Fatalf("RenderError = %q, want an explanation", doc.RenderError)
	}
	if !strings.Contains(doc.HTML, `id="root"`) {
		t.Fatalf("fallback HTML = %q, want the fetched shell", doc.HTML)
	}
}
