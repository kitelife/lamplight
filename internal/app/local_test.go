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
	pageURL, err := assets.register(dir, "page.html")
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
	aURL, err := assets.register(one, "a.html")
	if err != nil {
		t.Fatal(err)
	}
	bURL, err := assets.register(two, "b.html")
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
