package app

import (
	"archive/zip"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// makeEPUB writes a ZIP archive from name → content pairs.
func makeEPUB(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

const testEPUBContainer = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`

const testEPUBPackage = `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" unique-identifier="uid" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Sample   Book</dc:title>
    <dc:creator>Someone</dc:creator>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="ch1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="pic" href="images/pic.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`

const testEPUBChapter1 = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>One</title>
  <link rel="stylesheet" href="../styles/book.css"/>
  <style>p { background: url('../images/bg.png') }</style>
</head>
<body>
  <h1 id="start">Chapter One</h1>
  <p><img src="../images/pic.png" alt="pic"/></p>
  <p>
    <a href="chapter2.xhtml#part">Next</a>
    <a href="#start">Top</a>
    <a href="https://example.com/read">Web</a>
  </p>
</body>
</html>`

const testEPUBChapter2 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Two</title></head>
<body><h1 id="part">Chapter Two</h1><p>Ending.</p></body>
</html>`

const testEPUBNav = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc"><ol>
    <li><a href="text/chapter1.xhtml">Chapter One</a></li>
    <li><a href="text/chapter2.xhtml#part">Chapter Two</a></li>
  </ol></nav>
</body>
</html>`

func sampleEPUBFiles() map[string]string {
	return map[string]string{
		"META-INF/container.xml":    testEPUBContainer,
		"OEBPS/content.opf":         testEPUBPackage,
		"OEBPS/nav.xhtml":           testEPUBNav,
		"OEBPS/styles/book.css":     `body { background: url("../images/pic.png") }`,
		"OEBPS/text/chapter1.xhtml": testEPUBChapter1,
		"OEBPS/text/chapter2.xhtml": testEPUBChapter2,
		"OEBPS/images/pic.png":      "PNGDATA",
		"OEBPS/images/bg.png":       "BGDATA",
	}
}

func writeEPUBFile(t *testing.T, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "book.epub")
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestReadEPUBJoinsChapters(t *testing.T) {
	path := writeEPUBFile(t, makeEPUB(t, sampleEPUBFiles()))
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}, cacheDir: t.TempDir()}

	doc, err := docs.ReadEPUB(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Format != formatEPUB {
		t.Fatalf("format = %q, want %q", doc.Format, formatEPUB)
	}
	if doc.Title != "Sample Book" {
		t.Fatalf("title = %q", doc.Title)
	}
	if doc.LocalPath != path {
		t.Fatalf("local path = %q, want %q", doc.LocalPath, path)
	}
	if doc.SourceHash == "" {
		t.Fatal("source hash is empty")
	}

	html := doc.HTML
	for _, want := range []string{
		`id="lp-ch-0"`,
		`id="lp-ch-1"`,
		`href="#lp-ch-1"`,
		`href="#start"`,
		`href="https://example.com/read"`,
		`src="OEBPS/images/pic.png"`,
		`href="OEBPS/styles/book.css"`,
		`url('OEBPS/images/bg.png')`,
		`class="lp-epub-toc"`,
		`Chapter One`,
		`Chapter Two`,
	} {
		if !strings.Contains(html, want) {
			t.Errorf("joined page is missing %q", want)
		}
	}
	// The spine's order is preserved: chapter one comes before chapter two.
	if strings.Index(html, "Chapter One") > strings.Index(html, "Chapter Two") {
		t.Error("chapters are out of reading order")
	}

	// Resources are served from the extract root beside the page.
	base := strings.TrimSuffix(doc.URL, epubPageName)
	if got := getBody(t, base+"OEBPS/images/pic.png"); got != "PNGDATA" {
		t.Fatalf("served image = %q", got)
	}
	if got := getBody(t, base+"OEBPS/styles/book.css"); !strings.Contains(got, "body") {
		t.Fatalf("served stylesheet = %q", got)
	}
}

func TestReadEPUBReusesCachedExtract(t *testing.T) {
	files := sampleEPUBFiles()
	path := writeEPUBFile(t, makeEPUB(t, files))
	cache := t.TempDir()
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}, cacheDir: cache}

	if _, err := docs.ReadEPUB(context.Background(), path); err != nil {
		t.Fatal(err)
	}
	if _, err := docs.ReadEPUB(context.Background(), path); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(cache, "epub"))
	if err != nil {
		t.Fatal(err)
	}
	var books int
	for _, entry := range entries {
		if entry.IsDir() && !strings.HasPrefix(entry.Name(), "build-") {
			books++
		}
	}
	if books != 1 {
		t.Fatalf("cache holds %d extracts, want 1", books)
	}
}

func TestReadEPUBRejectsBrokenArchives(t *testing.T) {
	cache := t.TempDir()
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}, cacheDir: cache}

	broken := writeEPUBFile(t, []byte("not a zip"))
	if _, err := docs.ReadEPUB(context.Background(), broken); err == nil {
		t.Fatal("a non-ZIP file was accepted")
	}

	noContainer := writeEPUBFile(t, makeEPUB(t, map[string]string{"hello.txt": "hi"}))
	if _, err := docs.ReadEPUB(context.Background(), noContainer); err == nil || !strings.Contains(err.Error(), "container.xml") {
		t.Fatalf("error = %v, want a missing container error", err)
	}
}

func TestReadEPUBRejectsOtherFiles(t *testing.T) {
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}, cacheDir: t.TempDir()}
	if _, err := docs.ReadEPUB(context.Background(), "/tmp/book.zip"); err == nil {
		t.Fatal("a non-EPUB file was accepted")
	}
	if _, err := docs.ReadEPUB(context.Background(), "book.epub"); err == nil {
		t.Fatal("a relative path was accepted")
	}
}

func TestReadEPUBRejectsOversizedFile(t *testing.T) {
	cache := t.TempDir()
	docs := &Docs{local: newLocalAssets(), render: &Renderer{}, cacheDir: cache}

	path := filepath.Join(t.TempDir(), "huge.epub")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	// A sparse file: the size is over the limit without using the disk.
	if err := f.Truncate(epubLimit + 1); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	if _, err := docs.ReadEPUB(context.Background(), path); err == nil || !strings.Contains(err.Error(), "过大") {
		t.Fatalf("error = %v, want an explicit oversized-file error", err)
	}
	// Rejected before extraction: no cache directory was built for it.
	if entries, err := os.ReadDir(filepath.Join(cache, "epub")); err == nil {
		for _, entry := range entries {
			if entry.IsDir() {
				t.Fatalf("oversized EPUB left a cache entry %q", entry.Name())
			}
		}
	}
}

func TestUnpackEPUBSkipsUnsafeEntries(t *testing.T) {
	files := sampleEPUBFiles()
	delete(files, "META-INF/container.xml")
	files["../evil.txt"] = "outside"
	files["/absolute.txt"] = "absolute"
	data := makeEPUB(t, files)
	root := t.TempDir()
	parent := filepath.Dir(root)

	if err := unpackEPUB(data, root); err != nil {
		t.Fatal(err)
	}
	// The streaming entry point must enforce the same path rules.
	streamRoot := t.TempDir()
	if err := unpackEPUBReader(bytes.NewReader(data), int64(len(data)), streamRoot); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(parent, "evil.txt")); !os.IsNotExist(err) {
		t.Fatal("an unsafe archive entry escaped the extract root")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(streamRoot), "evil.txt")); !os.IsNotExist(err) {
		t.Fatal("an unsafe archive entry escaped the streaming extract root")
	}
	if _, err := os.Stat("/absolute.txt"); !os.IsNotExist(err) {
		t.Fatal("an absolute archive entry was written")
	}
}

func TestSafeEPUBName(t *testing.T) {
	for _, name := range []string{"../evil", "/abs", "a/../../b", `a\b`, "C:/x"} {
		if got, ok := safeEPUBName(name); ok {
			t.Errorf("safeEPUBName(%q) = %q, true; want false", name, got)
		}
	}
	for _, name := range []string{"OEBPS/text/ch1.xhtml", "META-INF/container.xml", "a/b.png"} {
		if got, ok := safeEPUBName(name); !ok || got != name {
			t.Errorf("safeEPUBName(%q) = %q, %v", name, got, ok)
		}
	}
}
