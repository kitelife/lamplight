package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMarkdownCacheReusesMatchingRender(t *testing.T) {
	docs := &Docs{local: newLocalAssets(), cacheDir: t.TempDir()}
	if got, err := docs.GetCachedMarkdown("/notes.md", "1", "abc"); err != nil || got != "" {
		t.Fatalf("empty cache = %q, %v", got, err)
	}
	if err := docs.CacheMarkdown("/notes.md", "1", "abc", "<p>hi</p>"); err != nil {
		t.Fatal(err)
	}
	if got, err := docs.GetCachedMarkdown("/notes.md", "1", "abc"); err != nil || got != "<p>hi</p>" {
		t.Fatalf("cached page = %q, %v", got, err)
	}
	// A changed source or another rendering pipeline must draw again.
	if got, _ := docs.GetCachedMarkdown("/notes.md", "2", "abc"); got != "" {
		t.Fatalf("cache hit across versions: %q", got)
	}
	if got, _ := docs.GetCachedMarkdown("/notes.md", "1", "def"); got != "" {
		t.Fatalf("cache hit across sources: %q", got)
	}
	// Another document has no page of its own.
	if got, _ := docs.GetCachedMarkdown("/other.md", "1", "abc"); got != "" {
		t.Fatalf("cache hit for another address: %q", got)
	}
}

func TestMarkdownCacheSkipsHugePages(t *testing.T) {
	docs := &Docs{local: newLocalAssets(), cacheDir: t.TempDir()}
	huge := strings.Repeat("x", markdownCacheMax+1)
	if err := docs.CacheMarkdown("/big.md", "1", "h", huge); err != nil {
		t.Fatal(err)
	}
	if got, _ := docs.GetCachedMarkdown("/big.md", "1", "h"); got != "" {
		t.Fatalf("an oversized page was kept: %d bytes", len(got))
	}
}

func TestReadMarkdownRejectsOtherFiles(t *testing.T) {
	docs := &Docs{local: newLocalAssets()}
	if _, err := docs.ReadMarkdown(context.Background(), "/tmp/notes.txt"); err == nil {
		t.Fatal("a non-Markdown file was accepted")
	}
	if _, err := docs.ReadMarkdown(context.Background(), "notes.md"); err == nil {
		t.Fatal("a relative path was accepted")
	}
}

func TestReadMarkdownServesSourceAndAssets(t *testing.T) {
	dir := t.TempDir()
	notes := filepath.Join(dir, "notes.md")
	source := "# Title\n\n![diagram](pic.png)\n"
	if err := os.WriteFile(notes, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pic.png"), []byte("png-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}

	docs := &Docs{local: newLocalAssets()}
	doc, err := docs.ReadMarkdown(context.Background(), notes)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Format != formatMarkdown {
		t.Fatalf("format = %q, want %q", doc.Format, formatMarkdown)
	}
	if doc.HTML != source {
		t.Fatalf("source = %q", doc.HTML)
	}
	if doc.LocalPath != notes {
		t.Fatalf("local path = %q", doc.LocalPath)
	}
	if doc.SourceHash != sourceHash([]byte(source)) {
		t.Fatalf("source hash = %q, want the hash of the file", doc.SourceHash)
	}
	if !strings.HasPrefix(doc.URL, "http://127.0.0.1:") || !strings.HasSuffix(doc.URL, "/notes.md") {
		t.Fatalf("page URL = %q, want a loopback URL of the file", doc.URL)
	}
	if got := getBody(t, doc.URL); got != source {
		t.Fatalf("served source = %q", got)
	}
	// The directory is served too, so relative images resolve beside it.
	if got := getBody(t, strings.TrimSuffix(doc.URL, "notes.md")+"pic.png"); got != "png-bytes" {
		t.Fatalf("served image = %q", got)
	}
}

func TestFetchDetectsMarkdownByContentType(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		_, _ = w.Write([]byte("# Fetched\n\nA paragraph.\n"))
	}))
	defer server.Close()

	docs := &Docs{local: newLocalAssets(), render: &Renderer{}}
	doc, err := docs.Fetch(context.Background(), server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Format != formatMarkdown {
		t.Fatalf("format = %q, want %q", doc.Format, formatMarkdown)
	}
	if !strings.Contains(doc.HTML, "# Fetched") {
		t.Fatalf("source = %q", doc.HTML)
	}
}

func TestFetchDetectsMarkdownByExtension(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Many servers serve .md files as plain text, without a charset;
		// the bytes must still arrive as the UTF-8 they are.
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("# 笔记\n\n这是一个段落。\n"))
	}))
	defer server.Close()

	docs := &Docs{local: newLocalAssets(), render: &Renderer{}}
	doc, err := docs.Fetch(context.Background(), server.URL+"/README.md")
	if err != nil {
		t.Fatal(err)
	}
	if doc.Format != formatMarkdown {
		t.Fatalf("format = %q, want %q", doc.Format, formatMarkdown)
	}
	if !strings.Contains(doc.HTML, "这是一个段落。") {
		t.Fatalf("source lost its UTF-8: %q", doc.HTML)
	}
}

func TestFetchKeepsHTMLFormat(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<h1>Page</h1>"))
	}))
	defer server.Close()

	docs := &Docs{local: newLocalAssets(), render: &Renderer{}}
	doc, err := docs.Fetch(context.Background(), server.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	if doc.Format != formatHTML {
		t.Fatalf("format = %q, want %q", doc.Format, formatHTML)
	}
}
