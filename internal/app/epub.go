package app

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/unicode"
)

// An EPUB is a ZIP archive of XHTML chapters plus the images, styles and
// fonts they use. The reader shows a book as one document: the archive is
// unpacked into a cache directory, the spine's chapters are joined in
// reading order with their resource URLs rebased onto the extract root, and
// that page is served over loopback beside those resources. Selection,
// marks, math and the document actions then work exactly as on a web page.

const (
	formatEPUB = "epub"

	// epubPageName is the joined document written into an extract root.
	epubPageName = "__lamplight_epub__.html"
	// epubMetaName records what the joined page was built from.
	epubMetaName = "__lamplight_epub__.json"

	// epubLimit bounds the archive the reader accepts; epubExtractMax
	// bounds it unpacked, so a ZIP bomb cannot fill the cache. The archive
	// is streamed from its file rather than held in memory, so this is a
	// policy limit, not a memory bound.
	epubLimit      = 512 << 20
	epubExtractMax = 1 << 30
	epubEntryMax   = 20000
	// epubCacheDirs bounds the books kept in the cache, least recently
	// read first; epubCacheBytes bounds their total unpacked size, so a few
	// huge books cannot fill the disk even within the directory count.
	epubCacheDirs  = 8
	epubCacheBytes = 2 << 30
	// epubBuildVersion invalidates joined pages whose builder changed.
	epubBuildVersion = "1"
)

// epubMeta is what a cached extract was built from.
type epubMeta struct {
	Version string `json:"version"`
	Hash    string `json:"hash"`
	Title   string `json:"title"`
}

// epubContainer is META-INF/container.xml: where the package document is.
type epubContainer struct {
	Rootfiles []struct {
		FullPath string `xml:"full-path,attr"`
	} `xml:"rootfiles>rootfile"`
}

// epubPackage is the package document (OPF): the book's title, its files
// and the reading order of its chapters.
type epubPackage struct {
	Metadata struct {
		Titles   []string `xml:"title"`
		Creators []string `xml:"creator"`
	} `xml:"metadata"`
	Manifest struct {
		Items []struct {
			ID         string `xml:"id,attr"`
			Href       string `xml:"href,attr"`
			MediaType  string `xml:"media-type,attr"`
			Properties string `xml:"properties,attr"`
		} `xml:"item"`
	} `xml:"manifest"`
	Spine struct {
		TOC  string `xml:"toc,attr"`
		Refs []struct {
			IDRef string `xml:"idref,attr"`
		} `xml:"itemref"`
	} `xml:"spine"`
}

const epubBaseCSS = `
  :root { color-scheme: light dark; }
  html { background: Canvas; }
  body { margin: 0; color: CanvasText; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif; font-size: 16px; line-height: 1.75; }
  .lp-epub { max-width: 780px; margin: 0 auto; padding: 40px 28px 96px; overflow-wrap: break-word; }
  .lp-epub img, .lp-epub svg, .lp-epub video, .lp-epub object, .lp-epub canvas { max-width: 100%; height: auto; }
  .lp-epub table { max-width: 100%; border-collapse: collapse; }
  .lp-epub pre { overflow-x: auto; }
  .lp-epub .lp-epub-chapter + .lp-epub-chapter { margin-top: 3em; padding-top: 2em; border-top: 1px solid color-mix(in srgb, CanvasText 18%, transparent); }
  .lp-epub details.lp-epub-toc { margin: 0 0 2em; padding: 0.6em 1em; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 8px; }
  .lp-epub details.lp-epub-toc summary { cursor: pointer; font-weight: 600; }
  .lp-epub details.lp-epub-toc ol { margin: 0.6em 0 0; padding-left: 1.6em; }
  .lp-epub details.lp-epub-toc li { margin: 0.25em 0; }
`

var (
	cssURLPattern    = regexp.MustCompile(`(?i)url\(\s*(['"]?)([^'")]+)['"]?\s*\)`)
	cssImportPattern = regexp.MustCompile(`(?i)@import\s+(['"])([^'"]+)['"]`)
	xmlEncoding      = regexp.MustCompile(`(?i)<\?xml[^>]*encoding="([^"]+)"`)
)

// ReadEPUB opens a local EPUB for reading. The archive is unpacked into the
// cache and the book's spine joined into one page, served over loopback
// with the book's own styles, images and fonts. The archive is streamed
// from its file, so a large book costs a buffer per entry rather than a
// copy of the whole file.
func (d *Docs) ReadEPUB(ctx context.Context, filePath string) (FetchedDoc, error) {
	if !filepath.IsAbs(filePath) {
		return FetchedDoc{}, errors.New("非法路径")
	}
	if !strings.EqualFold(filepath.Ext(filePath), ".epub") {
		return FetchedDoc{}, errors.New("仅支持 EPUB 文件")
	}
	f, err := os.Open(filePath)
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 EPUB 失败: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 EPUB 失败: %w", err)
	}
	if info.IsDir() {
		return FetchedDoc{}, errors.New("仅支持 EPUB 文件")
	}
	if info.Size() > epubLimit {
		return FetchedDoc{}, fmt.Errorf(
			"EPUB 文件过大：%.0f MiB，上限 %d MiB",
			float64(info.Size())/(1<<20), epubLimit>>20,
		)
	}
	if err := ctx.Err(); err != nil {
		return FetchedDoc{}, err
	}
	hash, err := sourceHashReader(f)
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 EPUB 失败: %w", err)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 EPUB 失败: %w", err)
	}
	dir, err := d.extractEPUB(ctx, hash, f, info.Size())
	if err != nil {
		return FetchedDoc{}, err
	}
	meta, err := readEPUBMeta(dir)
	if err != nil {
		return FetchedDoc{}, err
	}
	page, err := os.ReadFile(filepath.Join(dir, epubPageName))
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 EPUB 页面失败: %w", err)
	}
	pageURL, err := d.local.registerAll(dir, epubPageName)
	if err != nil {
		return FetchedDoc{}, err
	}
	return FetchedDoc{
		URL:        pageURL,
		HTML:       string(page),
		Format:     formatEPUB,
		Title:      meta.Title,
		LocalPath:  filePath,
		SourceHash: hash,
	}, nil
}

// extractEPUB unpacks an archive into a cache directory named by its hash,
// reusing an earlier extract of the same bytes. It reads the archive
// through r, so the caller can pass an open file and avoid buffering it.
// It returns the directory.
func (d *Docs) extractEPUB(ctx context.Context, hash string, r io.ReaderAt, size int64) (string, error) {
	cache, err := d.epubCacheDir()
	if err != nil {
		return "", err
	}
	// The builder version is part of the directory name: a new builder
	// gets a fresh extract instead of colliding with an old one that an
	// open tab may still be reading.
	dir := filepath.Join(cache, hash+"-v"+epubBuildVersion)
	if meta, err := readEPUBMeta(dir); err == nil && meta.Hash == hash && meta.Version == epubBuildVersion {
		if _, err := os.Stat(filepath.Join(dir, epubPageName)); err == nil {
			touchEPUB(dir)
			return dir, nil
		}
	}

	d.cacheMu.Lock()
	defer d.cacheMu.Unlock()
	// Another read may have finished the same book while this one waited.
	if meta, err := readEPUBMeta(dir); err == nil && meta.Hash == hash && meta.Version == epubBuildVersion {
		if _, err := os.Stat(filepath.Join(dir, epubPageName)); err == nil {
			touchEPUB(dir)
			return dir, nil
		}
	}

	tmp, err := os.MkdirTemp(cache, "build-*")
	if err != nil {
		return "", fmt.Errorf("创建 EPUB 缓存失败: %w", err)
	}
	defer os.RemoveAll(tmp)
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := unpackEPUBReader(r, size, tmp); err != nil {
		return "", err
	}
	title, err := buildEPUBPage(tmp)
	if err != nil {
		return "", err
	}
	if err := writeEPUBMeta(tmp, epubMeta{Version: epubBuildVersion, Hash: hash, Title: title}); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dir); err != nil {
		// A concurrent instance may have completed the same book; keep its
		// extract rather than failing the read.
		if meta, merr := readEPUBMeta(dir); merr == nil && meta.Hash == hash && meta.Version == epubBuildVersion {
			return dir, nil
		}
		// An interrupted earlier build can leave a directory without its
		// page; it is unusable, so replace it.
		if removeErr := os.RemoveAll(dir); removeErr == nil {
			if retryErr := os.Rename(tmp, dir); retryErr == nil {
				d.pruneEPUBCache(cache)
				return dir, nil
			}
		}
		return "", fmt.Errorf("保存 EPUB 缓存失败: %w", err)
	}
	d.pruneEPUBCache(cache)
	return dir, nil
}

// epubCacheDir returns the directory extracts live in, creating it.
func (d *Docs) epubCacheDir() (string, error) {
	if d.cacheDir != "" {
		dir := filepath.Join(d.cacheDir, "epub")
		return dir, os.MkdirAll(dir, 0o755)
	}
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return "", err
	}
	dir = filepath.Join(dir, "epub-cache")
	return dir, os.MkdirAll(dir, 0o755)
}

func readEPUBMeta(dir string) (epubMeta, error) {
	data, err := os.ReadFile(filepath.Join(dir, epubMetaName))
	if err != nil {
		return epubMeta{}, err
	}
	var meta epubMeta
	if err := json.Unmarshal(data, &meta); err != nil {
		return epubMeta{}, err
	}
	return meta, nil
}

func writeEPUBMeta(dir string, meta epubMeta) error {
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, epubMetaName), data, 0o644); err != nil {
		return fmt.Errorf("写入 EPUB 缓存信息失败: %w", err)
	}
	return nil
}

// touchEPUB marks an extract as just read, so pruning drops colder books.
func touchEPUB(dir string) {
	now := time.Now()
	_ = os.Chtimes(filepath.Join(dir, epubMetaName), now, now)
}

// pruneEPUBCache keeps the cache within both its directory count and its
// total size budget, dropping the least recently read books first.
func (d *Docs) pruneEPUBCache(cache string) {
	entries, err := os.ReadDir(cache)
	if err != nil {
		return
	}
	type book struct {
		name string
		mod  time.Time
		size int64
	}
	books := make([]book, 0, len(entries))
	var total int64
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), "build-") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		size := dirSize(filepath.Join(cache, entry.Name()))
		total += size
		books = append(books, book{entry.Name(), info.ModTime(), size})
	}
	sort.Slice(books, func(i, j int) bool { return books[i].mod.Before(books[j].mod) })
	for len(books) > epubCacheDirs || (total > epubCacheBytes && len(books) > 1) {
		b := books[0]
		books = books[1:]
		total -= b.size
		_ = os.RemoveAll(filepath.Join(cache, b.name))
	}
}

// dirSize adds the sizes of the regular files below dir. Errors are treated
// as zero: pruning is best-effort, never a reason to fail a read.
func dirSize(dir string) int64 {
	var total int64
	_ = filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		if info, err := entry.Info(); err == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}

// unpackEPUB writes the archive's files below root. It is a convenience
// wrapper for callers that already hold the archive in memory; the reader
// itself uses unpackEPUBReader on the open file.
func unpackEPUB(data []byte, root string) error {
	return unpackEPUBReader(bytes.NewReader(data), int64(len(data)), root)
}

// unpackEPUBReader writes the archive's files below root, reading through r.
// Entries that would escape root — absolute paths, "..", drive letters — are
// skipped, and the unpacked size is bounded.
func unpackEPUBReader(r io.ReaderAt, size int64, root string) error {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return fmt.Errorf("EPUB 文件损坏: %w", err)
	}
	if len(zr.File) > epubEntryMax {
		return errors.New("EPUB 文件条目过多")
	}
	var total uint64
	for _, f := range zr.File {
		name, ok := safeEPUBName(f.Name)
		if !ok || name == "" {
			continue
		}
		target := filepath.Join(root, filepath.FromSlash(name))
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		total += f.UncompressedSize64
		if total > epubExtractMax {
			return errors.New("EPUB 解压后体积过大")
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return fmt.Errorf("读取 EPUB 条目失败: %w", err)
		}
		limited := io.LimitReader(rc, int64(f.UncompressedSize64)+1)
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			rc.Close()
			return err
		}
		n, copyErr := io.Copy(out, limited)
		closeErr := out.Close()
		rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if uint64(n) > f.UncompressedSize64 {
			return fmt.Errorf("EPUB 条目 %q 的长度与声明不符", f.Name)
		}
	}
	return nil
}

// safeEPUBName turns an archive entry name into a relative slash path that
// stays below the extract root.
func safeEPUBName(name string) (string, bool) {
	if name == "" || strings.Contains(name, "\\") {
		return "", false
	}
	if strings.HasPrefix(name, "/") || path.IsAbs(name) {
		return "", false
	}
	clean := path.Clean(name)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", false
	}
	// A leading drive letter would be absolute on Windows.
	if strings.Contains(strings.SplitN(clean, "/", 2)[0], ":") {
		return "", false
	}
	return clean, true
}

// buildEPUBPage joins the spine into the page at the extract root and
// returns the book's title.
func buildEPUBPage(root string) (string, error) {
	pkg, opfPath, err := readEPUBPackage(root)
	if err != nil {
		return "", err
	}
	title := epubTitle(pkg)

	opfDir := path.Dir(opfPath)
	type manifestItem struct {
		href  string
		media string
		props string
	}
	items := make(map[string]manifestItem, len(pkg.Manifest.Items))
	byHref := make(map[string]string, len(pkg.Manifest.Items))
	for _, item := range pkg.Manifest.Items {
		href, ok := resolveEPUBPath(opfDir, item.Href)
		if !ok {
			continue
		}
		items[item.ID] = manifestItem{href: href, media: strings.ToLower(item.MediaType), props: item.Properties}
		byHref[href] = item.ID
	}

	type chapter struct {
		href  string
		index int
	}
	var chapters []chapter
	chapterIndex := make(map[string]int)
	for _, ref := range pkg.Spine.Refs {
		item, ok := items[ref.IDRef]
		if !ok || !isEPUBDocument(item.href, item.media) {
			continue
		}
		if _, seen := chapterIndex[item.href]; seen {
			continue
		}
		chapterIndex[item.href] = len(chapters)
		chapters = append(chapters, chapter{href: item.href, index: len(chapters)})
	}
	if len(chapters) == 0 {
		// Some malformed books have no usable spine: fall back to every
		// XHTML file in manifest order, so the book still opens.
		for _, item := range pkg.Manifest.Items {
			href, ok := resolveEPUBPath(opfDir, item.Href)
			if !ok || !isEPUBDocument(href, strings.ToLower(item.MediaType)) {
				continue
			}
			if _, seen := chapterIndex[href]; seen {
				continue
			}
			chapterIndex[href] = len(chapters)
			chapters = append(chapters, chapter{href: href, index: len(chapters)})
		}
	}
	if len(chapters) == 0 {
		return "", errors.New("EPUB 中没有可阅读的章节")
	}

	var head bytes.Buffer
	fmt.Fprintf(&head, `<meta charset="utf-8"><title>%s</title><style>%s</style>`, html.EscapeString(title), epubBaseCSS)
	seenStyles := map[string]bool{}
	var body bytes.Buffer
	for _, ch := range chapters {
		raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(ch.href)))
		if err != nil {
			continue
		}
		doc, err := html.Parse(bytes.NewReader(decodeEPUBDocument(raw)))
		if err != nil {
			continue
		}
		chapterDir := path.Dir(ch.href)
		// Head styles are copied out first, with their URLs rebased once;
		// the chapter's own rewrite below then handles the body.
		if headNode := findEPUBHead(doc); headNode != nil {
			collectEPUBHead(headNode, chapterDir, &head, seenStyles)
		}
		rewriteEPUBDoc(doc, ch.href, chapterDir, ch.index, chapterIndex)
		bodyNode := findEPUBBody(doc)
		if bodyNode == nil {
			continue
		}
		fmt.Fprintf(&body, `<section class="lp-epub-chapter" id="lp-ch-%d" data-epub-href="%s">`,
			ch.index, html.EscapeString(ch.href))
		for child := bodyNode.FirstChild; child != nil; child = child.NextSibling {
			if err := html.Render(&body, child); err != nil {
				break
			}
		}
		body.WriteString("</section>")
	}
	if body.Len() == 0 {
		return "", errors.New("EPUB 中没有可显示的内容")
	}

	var page bytes.Buffer
	page.WriteString("<!DOCTYPE html><html><head>")
	page.Write(head.Bytes())
	page.WriteString("</head><body><article class=\"lp-epub\">")
	writeEPUBTOC(&page, root, pkg, opfDir, chapterIndex)
	page.Write(body.Bytes())
	page.WriteString("</article></body></html>")
	if err := os.WriteFile(filepath.Join(root, epubPageName), page.Bytes(), 0o644); err != nil {
		return "", fmt.Errorf("写入 EPUB 页面失败: %w", err)
	}
	return title, nil
}

// unmarshalEPUBXML parses package metadata, honoring its declared encoding.
func unmarshalEPUBXML(data []byte, v any) error {
	dec := xml.NewDecoder(bytes.NewReader(data))
	dec.CharsetReader = charset.NewReaderLabel
	return dec.Decode(v)
}

// readEPUBPackage finds the package document through container.xml and
// parses it.
func readEPUBPackage(root string) (epubPackage, string, error) {
	container, err := os.ReadFile(filepath.Join(root, "META-INF", "container.xml"))
	if err != nil {
		return epubPackage{}, "", errors.New("EPUB 缺少 META-INF/container.xml")
	}
	var c epubContainer
	if err := unmarshalEPUBXML(container, &c); err != nil {
		return epubPackage{}, "", fmt.Errorf("解析 container.xml 失败: %w", err)
	}
	if len(c.Rootfiles) == 0 || strings.TrimSpace(c.Rootfiles[0].FullPath) == "" {
		return epubPackage{}, "", errors.New("EPUB 未声明包文档")
	}
	opfPath, ok := safeEPUBName(c.Rootfiles[0].FullPath)
	if !ok {
		return epubPackage{}, "", errors.New("EPUB 包文档路径非法")
	}
	opfPath = unescapeEPUBPath(opfPath)
	if _, ok := safeEPUBName(opfPath); !ok {
		return epubPackage{}, "", errors.New("EPUB 包文档路径非法")
	}
	raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(opfPath)))
	if err != nil {
		return epubPackage{}, "", fmt.Errorf("读取 EPUB 包文档失败: %w", err)
	}
	var pkg epubPackage
	if err := unmarshalEPUBXML(raw, &pkg); err != nil {
		return epubPackage{}, "", fmt.Errorf("解析 EPUB 包文档失败: %w", err)
	}
	return pkg, opfPath, nil
}

func epubTitle(pkg epubPackage) string {
	for _, title := range pkg.Metadata.Titles {
		if t := strings.Join(strings.Fields(title), " "); t != "" {
			return t
		}
	}
	return ""
}

// isEPUBDocument reports whether a manifest item is an XHTML reading
// document.
func isEPUBDocument(href, media string) bool {
	if strings.Contains(media, "xhtml") || strings.Contains(media, "html") {
		return true
	}
	switch strings.ToLower(path.Ext(href)) {
	case ".xhtml", ".html", ".htm":
		return true
	}
	return false
}

// findEPUBHead returns the document's head node.
func findEPUBHead(n *html.Node) *html.Node {
	if n.Type == html.ElementNode && n.Data == "head" {
		return n
	}
	for child := n.FirstChild; child != nil; child = child.NextSibling {
		if head := findEPUBHead(child); head != nil {
			return head
		}
	}
	return nil
}

// findEPUBBody returns the document's body node.
func findEPUBBody(n *html.Node) *html.Node {
	if n.Type == html.ElementNode && n.Data == "body" {
		return n
	}
	for child := n.FirstChild; child != nil; child = child.NextSibling {
		if body := findEPUBBody(child); body != nil {
			return body
		}
	}
	return nil
}

// collectEPUBHead adds a chapter's stylesheet links and inline styles to the
// joined page's head, once each, with their URLs rebased.
func collectEPUBHead(doc *html.Node, chapterDir string, out *bytes.Buffer, seen map[string]bool) {
	if doc.Type == html.ElementNode && doc.Data == "link" {
		if !hasEPUBRel(doc, "stylesheet") {
			return
		}
		for i := range doc.Attr {
			if doc.Attr[i].Key == "href" {
				if target, _, ok := resolveEPUBRef(chapterDir, doc.Attr[i].Val); ok {
					href := escapeEPUBPath(target)
					if !seen[href] {
						seen[href] = true
						fmt.Fprintf(out, `<link rel="stylesheet" href="%s">`, html.EscapeString(href))
					}
				}
			}
		}
		return
	}
	if doc.Type == html.ElementNode && doc.Data == "style" {
		var css strings.Builder
		for child := doc.FirstChild; child != nil; child = child.NextSibling {
			if child.Type == html.TextNode {
				css.WriteString(child.Data)
			}
		}
		rewritten := rewriteEPUBCSS(css.String(), chapterDir)
		if strings.TrimSpace(rewritten) != "" && !seen[rewritten] {
			seen[rewritten] = true
			fmt.Fprintf(out, "<style>%s</style>", rewritten)
		}
		return
	}
	for child := doc.FirstChild; child != nil; child = child.NextSibling {
		collectEPUBHead(child, chapterDir, out, seen)
	}
}

func hasEPUBRel(n *html.Node, want string) bool {
	for _, attr := range n.Attr {
		if attr.Key != "rel" {
			continue
		}
		for _, rel := range strings.Fields(strings.ToLower(attr.Val)) {
			if rel == want {
				return true
			}
		}
	}
	return false
}

// rewriteEPUBDoc rebases a chapter's resource URLs onto the extract root and
// turns links between chapters into in-page anchors. chapterIndex maps a
// chapter's path to the section id in the joined page.
func rewriteEPUBDoc(n *html.Node, chapterHref, chapterDir string, index int, chapterIndex map[string]int) {
	if n.Type == html.ElementNode {
		switch n.Data {
		case "style":
			for child := n.FirstChild; child != nil; child = child.NextSibling {
				if child.Type == html.TextNode {
					child.Data = rewriteEPUBCSS(child.Data, chapterDir)
				}
			}
		case "a":
			for i := range n.Attr {
				attr := &n.Attr[i]
				if attr.Key != "href" {
					continue
				}
				if target, frag, ok := resolveEPUBRef(chapterDir, attr.Val); ok {
					if target == "" {
						if frag != "" {
							attr.Val = "#" + frag
						}
						continue
					}
					if target == chapterHref {
						if frag != "" {
							attr.Val = "#" + frag
						}
						continue
					}
					if want, found := chapterIndex[target]; found {
						attr.Val = "#lp-ch-" + strconv.Itoa(want)
						continue
					}
					// A link to a resource that is not a chapter would
					// leave the reader; it has no useful target here.
					attr.Val = "#lp-ch-" + strconv.Itoa(index)
				}
			}
		default:
			for i := range n.Attr {
				attr := &n.Attr[i]
				switch attr.Key {
				case "src", "poster", "data", "href", "xlink:href":
					// A head stylesheet was already rebased when it was
					// copied into the joined page's head.
					if n.Data == "link" {
						continue
					}
					if target, frag, ok := resolveEPUBRef(chapterDir, attr.Val); ok {
						if target == "" {
							if frag != "" {
								attr.Val = "#" + frag
							}
							continue
						}
						attr.Val = escapeEPUBPath(target)
					}
				case "srcset":
					attr.Val = rewriteEPUBSrcset(attr.Val, chapterDir)
				}
			}
		}
	}
	for child := n.FirstChild; child != nil; child = child.NextSibling {
		rewriteEPUBDoc(child, chapterHref, chapterDir, index, chapterIndex)
	}
}

// rewriteEPUBSrcset rebases each candidate of a srcset.
func rewriteEPUBSrcset(value, chapterDir string) string {
	parts := strings.Split(value, ",")
	for i, part := range parts {
		fields := strings.Fields(strings.TrimSpace(part))
		if len(fields) == 0 {
			continue
		}
		if target, _, ok := resolveEPUBRef(chapterDir, fields[0]); ok && target != "" {
			fields[0] = escapeEPUBPath(target)
			parts[i] = strings.Join(fields, " ")
		}
	}
	return strings.Join(parts, ", ")
}

// rewriteEPUBCSS rebases the url(...) and @import references of a style
// sheet (or a style element) onto the extract root.
func rewriteEPUBCSS(css, baseDir string) string {
	css = cssURLPattern.ReplaceAllStringFunc(css, func(m string) string {
		sub := cssURLPattern.FindStringSubmatch(m)
		if len(sub) < 3 {
			return m
		}
		quote, ref := sub[1], strings.TrimSpace(sub[2])
		if target, _, ok := resolveEPUBRef(baseDir, ref); ok && target != "" {
			return "url(" + quote + escapeEPUBPath(target) + quote + ")"
		}
		return m
	})
	// @import "file.css" and @import url(...) both point at local files.
	return cssImportPattern.ReplaceAllStringFunc(css, func(m string) string {
		sub := cssImportPattern.FindStringSubmatch(m)
		if len(sub) < 3 {
			return m
		}
		if target, _, ok := resolveEPUBRef(baseDir, strings.TrimSpace(sub[2])); ok && target != "" {
			return `@import ` + sub[1] + escapeEPUBPath(target) + sub[1]
		}
		return m
	})
}

// resolveEPUBRef resolves a reference found in a chapter at baseDir. It
// answers target — a cleaned path below the extract root, "" for a pure
// fragment — and the fragment. External references (http(s), data:, mailto:
// and the like) answer ok=false and are left alone.
func resolveEPUBRef(baseDir, ref string) (target, frag string, ok bool) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", "", false
	}
	if strings.HasPrefix(ref, "#") {
		return "", ref[1:], true
	}
	lower := strings.ToLower(ref)
	for _, scheme := range []string{"http:", "https:", "data:", "mailto:", "tel:", "javascript:", "blob:", "ftp:"} {
		if strings.HasPrefix(lower, scheme) {
			return "", "", false
		}
	}
	if strings.HasPrefix(ref, "//") {
		return "", "", false
	}
	ref, frag = splitEPUBFragment(ref)
	if ref == "" {
		return "", frag, true
	}
	var joined string
	if strings.HasPrefix(ref, "/") {
		joined = path.Clean(strings.TrimPrefix(ref, "/"))
	} else {
		joined = path.Clean(path.Join(baseDir, ref))
	}
	if joined == "." || joined == ".." || strings.HasPrefix(joined, "../") {
		return "", "", false
	}
	return joined, frag, true
}

// splitEPUBFragment separates a URL's fragment (and query, which local
// files do not need) from its path.
func splitEPUBFragment(ref string) (string, string) {
	frag := ""
	if i := strings.IndexByte(ref, '#'); i >= 0 {
		frag = ref[i+1:]
		ref = ref[:i]
	}
	if i := strings.IndexByte(ref, '?'); i >= 0 {
		ref = ref[:i]
	}
	return unescapeEPUBPath(ref), frag
}

// resolveEPUBPath resolves a manifest href against the package's directory.
func resolveEPUBPath(opfDir, href string) (string, bool) {
	href = strings.TrimSpace(href)
	if href == "" {
		return "", false
	}
	lower := strings.ToLower(href)
	for _, scheme := range []string{"http:", "https:", "data:"} {
		if strings.HasPrefix(lower, scheme) {
			return "", false
		}
	}
	href = unescapeEPUBPath(href)
	joined := path.Clean(path.Join(opfDir, href))
	if joined == "." || joined == ".." || strings.HasPrefix(joined, "../") {
		return "", false
	}
	return joined, true
}

func unescapeEPUBPath(p string) string {
	if decoded, err := url.PathUnescape(p); err == nil {
		return decoded
	}
	return p
}

// escapeEPUBPath makes a filesystem path safe inside an HTML attribute.
func escapeEPUBPath(p string) string {
	return (&url.URL{Path: p}).EscapedPath()
}

// decodeEPUBDocument converts a chapter to UTF-8, honoring the XML
// declaration when the file is not already UTF-8.
func decodeEPUBDocument(raw []byte) []byte {
	if bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		return bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	}
	var enc encoding.Encoding
	switch {
	case bytes.HasPrefix(raw, []byte{0xFF, 0xFE}):
		enc = unicode.UTF16(unicode.LittleEndian, unicode.UseBOM)
	case bytes.HasPrefix(raw, []byte{0xFE, 0xFF}):
		enc = unicode.UTF16(unicode.BigEndian, unicode.UseBOM)
	}
	name := "utf-8"
	if m := xmlEncoding.FindSubmatch(raw[:min(len(raw), 256)]); len(m) == 2 {
		name = string(m[1])
	}
	if enc == nil && (strings.EqualFold(name, "utf-8") || strings.EqualFold(name, "utf8")) {
		return raw
	}
	if enc == nil {
		if looked, _ := charset.Lookup(name); looked != nil {
			enc = looked
		}
	}
	if enc == nil {
		return raw
	}
	decoded, err := enc.NewDecoder().Bytes(raw)
	if err != nil {
		return raw
	}
	return decoded
}

// writeEPUBTOC writes a folded table of contents above the chapters when
// the book carries one (EPUB 3 nav or EPUB 2 NCX).
func writeEPUBTOC(out *bytes.Buffer, root string, pkg epubPackage, opfDir string, chapterIndex map[string]int) {
	var entries []epubTOCEntry
	// EPUB 3: the manifest item marked nav.
	for _, item := range pkg.Manifest.Items {
		if !strings.Contains(item.Properties, "nav") {
			continue
		}
		href, ok := resolveEPUBPath(opfDir, item.Href)
		if !ok {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(href)))
		if err != nil {
			continue
		}
		doc, err := html.Parse(bytes.NewReader(decodeEPUBDocument(raw)))
		if err != nil {
			continue
		}
		entries = readEPUBNav(doc, path.Dir(href))
		if len(entries) > 0 {
			break
		}
	}
	if len(entries) == 0 {
		for _, item := range pkg.Manifest.Items {
			if item.ID != pkg.Spine.TOC && !strings.Contains(strings.ToLower(item.MediaType), "dtbncx") {
				continue
			}
			href, ok := resolveEPUBPath(opfDir, item.Href)
			if !ok {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(href)))
			if err != nil {
				continue
			}
			entries = readEPUBNCX(raw, path.Dir(href))
			if len(entries) > 0 {
				break
			}
		}
	}
	if len(entries) == 0 {
		return
	}
	out.WriteString(`<details class="lp-epub-toc"><summary>目录</summary><ol>`)
	for _, e := range entries {
		text := strings.Join(strings.Fields(e.text), " ")
		if text == "" {
			continue
		}
		href := e.href
		if e.target != "" {
			if idx, ok := chapterIndex[e.target]; ok {
				href = "#lp-ch-" + strconv.Itoa(idx)
			}
		}
		fmt.Fprintf(out, `<li><a href="%s">%s</a></li>`, html.EscapeString(href), html.EscapeString(text))
	}
	out.WriteString(`</ol></details>`)
}

type epubTOCEntry struct {
	text   string
	href   string
	target string
}

// readEPUBNav pulls the toc nav's links out of an EPUB 3 navigation
// document.
func readEPUBNav(n *html.Node, navDir string) []epubTOCEntry {
	var nav *html.Node
	var walk func(*html.Node)
	walk = func(node *html.Node) {
		if nav != nil {
			return
		}
		if node.Type == html.ElementNode && node.Data == "nav" {
			for _, attr := range node.Attr {
				if strings.HasSuffix(attr.Key, "type") && attr.Val == "toc" {
					nav = node
					return
				}
			}
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			walk(child)
		}
	}
	walk(n)
	if nav == nil {
		return nil
	}
	var entries []epubTOCEntry
	var collect func(*html.Node)
	collect = func(node *html.Node) {
		if node.Type == html.ElementNode && node.Data == "a" {
			var href, text string
			for _, attr := range node.Attr {
				if attr.Key == "href" {
					href = attr.Val
				}
			}
			text = strings.TrimSpace(nodeText(node))
			if target, frag, ok := resolveEPUBRef(navDir, href); ok && target != "" {
				entries = append(entries, epubTOCEntry{text: text, href: "#" + frag, target: target})
			}
			return
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			collect(child)
		}
	}
	collect(nav)
	return entries
}

// readEPUBNCX pulls the navigation points out of an EPUB 2 NCX.
func readEPUBNCX(raw []byte, navDir string) []epubTOCEntry {
	type navPoint struct {
		Label struct {
			Text string `xml:"text"`
		} `xml:"navLabel"`
		Content struct {
			Src string `xml:"src,attr"`
		} `xml:"content"`
		Points []navPoint `xml:"navPoint"`
	}
	var ncx struct {
		Points []navPoint `xml:"navMap>navPoint"`
	}
	if err := unmarshalEPUBXML(raw, &ncx); err != nil {
		return nil
	}
	var entries []epubTOCEntry
	var walk func([]navPoint)
	walk = func(points []navPoint) {
		for _, p := range points {
			if target, frag, ok := resolveEPUBRef(navDir, p.Content.Src); ok && target != "" {
				entries = append(entries, epubTOCEntry{text: p.Label.Text, href: "#" + frag, target: target})
			}
			walk(p.Points)
		}
	}
	walk(ncx.Points)
	return entries
}

func nodeText(n *html.Node) string {
	var b strings.Builder
	var walk func(*html.Node)
	walk = func(node *html.Node) {
		if node.Type == html.TextNode {
			b.WriteString(node.Data)
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			walk(child)
		}
	}
	walk(n)
	return b.String()
}
