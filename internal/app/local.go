package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"golang.org/x/net/html"
)

// localAssets serves files for a locally opened document over loopback. It
// never exposes an arbitrarily wide directory: the page's own file and the
// static assets it references are registered individually, dotfiles and
// symlink escapes are refused, and every opened document gets an unguessable
// prefix so one page cannot reach another one's files.
type localAssets struct {
	mu    sync.Mutex
	base  string
	roots map[string]localRoot
	// files are single files (a PDF, say) served under their own prefix, so
	// a reader can hand pdf.js a URL and let it fetch ranges lazily instead
	// of carrying the whole document across the bridge.
	files map[string]string
}

// localRoot is one directory served under a prefix. allow names the relative
// files the page may read; all is set for an unpacked EPUB, whose whole
// extract root is book content.
type localRoot struct {
	dir     string
	dirReal string
	allow   map[string]bool
	all     bool
}

func newLocalAssets() *localAssets {
	return &localAssets{roots: map[string]localRoot{}, files: map[string]string{}}
}

// registerScoped serves dir under a new prefix, but only the relative files
// named in allow (plus the page itself) are reachable.
func (l *localAssets) registerScoped(dir, name string, allow map[string]bool) (string, error) {
	return l.registerRoot(dir, name, allow, false)
}

// registerAll serves a directory that is entirely generated content — an
// unpacked EPUB — every file below it stays inside that extract root.
func (l *localAssets) registerAll(dir, name string) (string, error) {
	return l.registerRoot(dir, name, nil, true)
}

// registerRoot adds one prefix for dir. Called with mu held inside start.
func (l *localAssets) registerRoot(dir, name string, allow map[string]bool, all bool) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.roots == nil {
		l.roots = map[string]localRoot{}
	}
	if l.base == "" {
		if err := l.start(); err != nil {
			return "", err
		}
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	prefix, err := newPrefix()
	if err != nil {
		return "", err
	}
	scoped := map[string]bool{}
	if !all {
		for rel := range allow {
			if clean, ok := cleanLocalPath(rel); ok {
				scoped[clean] = true
			}
		}
	}
	l.roots[prefix] = localRoot{dir: abs, dirReal: real, allow: scoped, all: all}
	return l.base + "/" + prefix + "/" + url.PathEscape(name), nil
}

// registerFile serves one file under a new prefix and returns its URL. The
// file's directory is not listed: only the named file is reachable, and its
// prefix is unguessable. Range requests work, so a PDF reader can fetch it
// page by page.
func (l *localAssets) registerFile(path string) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.files == nil {
		l.files = map[string]string{}
	}
	if l.base == "" {
		if err := l.start(); err != nil {
			return "", err
		}
	}
	prefix, err := newPrefix()
	if err != nil {
		return "", err
	}
	name := filepath.Base(path)
	l.files[prefix] = path
	return l.base + "/" + prefix + "/" + url.PathEscape(name), nil
}

// start listens on loopback and serves registered files. Called with mu held.
func (l *localAssets) start() error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("启动本地资源服务失败: %w", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", l.serve)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	l.base = "http://" + ln.Addr().String()
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("lamplight: local assets: %v", err)
		}
	}()
	return nil
}

// serve answers /<prefix>/<relative path>. Only registered files, or files
// inside a root's allow-list, are served; paths with dotfile segments and
// symlinks pointing outside the root are refused.
func (l *localAssets) serve(w http.ResponseWriter, r *http.Request) {
	prefix, rel, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if !ok || rel == "" {
		http.NotFound(w, r)
		return
	}
	l.mu.Lock()
	file, isFile := l.files[prefix]
	root, found := l.roots[prefix]
	l.mu.Unlock()
	if isFile {
		// Only the registered file is reachable, by its own name.
		if rel != filepath.Base(file) {
			http.NotFound(w, r)
			return
		}
		serveLocalFile(w, r, file)
		return
	}
	if !found {
		http.NotFound(w, r)
		return
	}
	cleaned := path.Clean("/" + rel)
	relSlash := strings.TrimPrefix(cleaned, "/")
	if relSlash == "" || relSlash == "." || hasHiddenSegment(relSlash) {
		http.NotFound(w, r)
		return
	}
	if !root.all && !root.allow[relSlash] {
		http.NotFound(w, r)
		return
	}
	full, realRel, ok := resolveLocalPath(root.dir, root.dirReal, relSlash)
	if !ok {
		http.NotFound(w, r)
		return
	}
	if !root.all && !root.allow[realRel] {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Cache-Control", "no-cache")
	serveLocalFile(w, r, full)
}

// serveLocalFile answers one registered file. http.ServeContent handles
// Range, content type and conditional requests, so a PDF reader can stream
// it. The reader is wrapped so net/http does not take the sendfile path: a
// sandbox that restricts sendfile would otherwise cut the response short,
// while the buffered copy still streams page by page.
func serveLocalFile(w http.ResponseWriter, r *http.Request, path string) {
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, info.Name(), info.ModTime(), bufferedFile{f})
}

// bufferedFile hides *os.File's concrete type from net/http, keeping the
// response on the portable read/copy path.
type bufferedFile struct{ f *os.File }

func (b bufferedFile) Read(p []byte) (int, error) { return b.f.Read(p) }

func (b bufferedFile) Seek(offset int64, whence int) (int64, error) {
	return b.f.Seek(offset, whence)
}

// resolve maps a URL this server hands out back to the file it stands for,
// so a page opened from a local link keeps its file path in the session.
func (l *localAssets) resolve(rawURL string) (string, bool) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "http" {
		return "", false
	}
	l.mu.Lock()
	base := l.base
	l.mu.Unlock()
	if base == "" || base != "http://"+u.Host {
		return "", false
	}
	prefix, rel, ok := strings.Cut(strings.TrimPrefix(u.Path, "/"), "/")
	if !ok || rel == "" {
		return "", false
	}
	relSlash := strings.TrimPrefix(path.Clean("/"+rel), "/")
	if relSlash == "" || relSlash == "." || hasHiddenSegment(relSlash) {
		return "", false
	}
	l.mu.Lock()
	root, found := l.roots[prefix]
	l.mu.Unlock()
	if !found || (!root.all && !root.allow[relSlash]) {
		return "", false
	}
	full, realRel, ok := resolveLocalPath(root.dir, root.dirReal, relSlash)
	if !ok || (!root.all && !root.allow[realRel]) {
		return "", false
	}
	return full, true
}

// resolveLocalPath opens rel below root without allowing a symlink to leave
// it. It returns the resolved file path and its path relative to the root.
func resolveLocalPath(rootDir, rootReal, rel string) (string, string, bool) {
	full := filepath.Join(rootDir, filepath.FromSlash(rel))
	real, err := filepath.EvalSymlinks(full)
	if err != nil {
		return "", "", false
	}
	if !withinDir(rootReal, real) {
		return "", "", false
	}
	info, err := os.Lstat(real)
	if err != nil || !info.Mode().IsRegular() {
		return "", "", false
	}
	realRel, err := filepath.Rel(rootReal, real)
	if err != nil {
		return "", "", false
	}
	return real, filepath.ToSlash(realRel), true
}

// withinDir reports whether path stays inside dir.
func withinDir(dir, path string) bool {
	rel, err := filepath.Rel(dir, path)
	if err != nil || filepath.IsAbs(rel) {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// hasHiddenSegment reports whether a slash path has a dotfile segment.
func hasHiddenSegment(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

// cleanLocalPath normalizes a slash path and rejects escapes and dotfiles.
func cleanLocalPath(raw string) (string, bool) {
	if raw == "" || strings.Contains(raw, "\\") {
		return "", false
	}
	rel := strings.TrimPrefix(path.Clean("/"+raw), "/")
	if rel == "" || rel == "." || hasHiddenSegment(rel) {
		return "", false
	}
	return rel, true
}

// newPrefix makes the unguessable path segment of one registered directory.
func newPrefix() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

const (
	// maxScannedAssets bounds the static asset allow-list built for one
	// local page; maxScannedCSS bounds one stylesheet read while walking it.
	maxScannedAssets = 256
	maxScannedCSS    = 4 << 20
)

// localAssetExts are the file kinds a local page may load as assets. Text,
// JSON, config and archive files are deliberately absent: a malicious HTML
// file in the same folder must not be able to read them as a resource.
var localAssetExts = map[string]bool{
	".html": true, ".htm": true,
	".css": true, ".js": true, ".mjs": true,
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
	".svg": true, ".avif": true, ".bmp": true, ".ico": true, ".cur": true,
	".woff": true, ".woff2": true, ".ttf": true, ".otf": true, ".eot": true,
	".mp4": true, ".webm": true, ".ogg": true, ".ogv": true, ".mp3": true,
	".wav": true, ".m4a": true, ".m4v": true, ".mov": true, ".vtt": true,
	".wasm": true,
}

var (
	schemeRef      = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*:`)
	mdImagePattern = regexp.MustCompile(`!\[[^\]]*\]\(\s*<?([^)\s>]+)>?`)
	mdDefPattern   = regexp.MustCompile(`(?m)^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?`)
)

// localAllowlist builds the set of relative files a local document may load.
type localAllowlist struct {
	dir     string
	allow   map[string]bool
	pending []string
}

func newLocalAllowlist(dir, entry string) *localAllowlist {
	a := &localAllowlist{dir: dir, allow: map[string]bool{}}
	if rel, ok := cleanLocalPath(entry); ok {
		a.allow[rel] = true
	}
	return a
}

// add resolves one reference relative to base and allows it when it names an
// existing asset file below the directory.
func (a *localAllowlist) add(base, raw string) {
	if len(a.allow) >= maxScannedAssets {
		return
	}
	rel, ok := resolveLocalRef(base, raw)
	if !ok || !localAssetExts[strings.ToLower(path.Ext(rel))] {
		return
	}
	if !regularFileBelow(a.dir, rel) || a.allow[rel] {
		return
	}
	a.allow[rel] = true
	if strings.EqualFold(path.Ext(rel), ".css") {
		a.pending = append(a.pending, rel)
	}
}

// scanCSS reads the linked stylesheets found so far and follows the fonts,
// images and @imports they name.
func (a *localAllowlist) scanCSS() {
	for len(a.pending) > 0 && len(a.allow) < maxScannedAssets {
		css := a.pending[0]
		a.pending = a.pending[1:]
		data, err := readSmallFile(filepath.Join(a.dir, filepath.FromSlash(css)), maxScannedCSS)
		if err != nil {
			continue
		}
		base := path.Dir(css)
		if base == "." {
			base = ""
		}
		for _, raw := range collectCSSRefs(string(data)) {
			a.add(base, raw)
		}
	}
}

// collectHTMLAssets returns the page file plus the static assets named by
// its markup, inline styles and linked stylesheets.
func collectHTMLAssets(dir, entry string, body []byte) map[string]bool {
	a := newLocalAllowlist(dir, entry)
	direct, cssRefs := collectHTMLRefs(body)
	for _, raw := range direct {
		a.add("", raw)
	}
	for _, raw := range cssRefs {
		a.add("", raw)
	}
	a.scanCSS()
	return a.allow
}

// collectMarkdownAssets allows the images and other assets a Markdown file
// names, so its directory is not exposed wholesale.
func collectMarkdownAssets(dir, entry string, body []byte) map[string]bool {
	a := newLocalAllowlist(dir, entry)
	direct, cssRefs := collectHTMLRefs(body)
	for _, raw := range direct {
		a.add("", raw)
	}
	for _, raw := range cssRefs {
		a.add("", raw)
	}
	for _, m := range mdImagePattern.FindAllSubmatch(body, -1) {
		a.add("", string(m[1]))
	}
	for _, m := range mdDefPattern.FindAllSubmatch(body, -1) {
		a.add("", string(m[1]))
	}
	a.scanCSS()
	return a.allow
}

// collectHTMLRefs walks markup for asset references: URL attributes and
// CSS urls found in style attributes or <style> blocks.
func collectHTMLRefs(body []byte) (direct, cssRefs []string) {
	z := html.NewTokenizer(bytes.NewReader(body))
	inStyle := false
	for {
		switch z.Next() {
		case html.ErrorToken:
			return direct, cssRefs
		case html.TextToken:
			if inStyle {
				cssRefs = append(cssRefs, collectCSSRefs(string(z.Text()))...)
			}
		case html.EndTagToken:
			name, _ := z.TagName()
			if strings.EqualFold(string(name), "style") {
				inStyle = false
			}
		case html.StartTagToken, html.SelfClosingTagToken:
			name, hasAttr := z.TagName()
			tag := strings.ToLower(string(name))
			// A style element opens raw text mode; its content arrives
			// as text tokens until </style>.
			if tag == "style" {
				inStyle = true
			}
			attrs := map[string]string{}
			for hasAttr {
				var k, v []byte
				k, v, hasAttr = z.TagAttr()
				attrs[strings.ToLower(string(k))] = string(v)
			}
			addTagRefs(tag, attrs, &direct, &cssRefs)
		}
	}
}

func addTagRefs(tag string, attrs map[string]string, direct, cssRefs *[]string) {
	addSrcset := func(v string) {
		for _, part := range strings.Split(v, ",") {
			fields := strings.Fields(strings.TrimSpace(part))
			if len(fields) > 0 {
				*direct = append(*direct, fields[0])
			}
		}
	}
	addAttr := func(name string) {
		if v, ok := attrs[name]; ok && strings.TrimSpace(v) != "" {
			*direct = append(*direct, v)
		}
	}
	switch tag {
	case "link":
		rel := strings.ToLower(attrs["rel"])
		if strings.Contains(rel, "stylesheet") || strings.Contains(rel, "preload") || strings.Contains(rel, "modulepreload") {
			addAttr("href")
			if v, ok := attrs["imagesrcset"]; ok {
				addSrcset(v)
			}
		}
	case "img", "source", "video", "audio", "track", "script", "embed", "input", "iframe", "image", "use", "feimage":
		addAttr("src")
		addAttr("href")
		addAttr("xlink:href")
		addAttr("poster")
		for _, name := range []string{"srcset", "imagesrcset"} {
			if v, ok := attrs[name]; ok {
				addSrcset(v)
			}
		}
	default:
		addAttr("src")
		if v, ok := attrs["srcset"]; ok {
			addSrcset(v)
		}
		if v, ok := attrs["imagesrcset"]; ok {
			addSrcset(v)
		}
	}
	addAttr("background")
	if v, ok := attrs["style"]; ok {
		*cssRefs = append(*cssRefs, collectCSSRefs(v)...)
	}
}

// collectCSSRefs extracts url(...) and quoted @import targets from CSS.
func collectCSSRefs(css string) []string {
	var refs []string
	for _, m := range cssURLPattern.FindAllStringSubmatch(css, -1) {
		if len(m) >= 3 {
			refs = append(refs, m[2])
		}
	}
	for _, m := range cssImportPattern.FindAllStringSubmatch(css, -1) {
		if len(m) >= 3 {
			refs = append(refs, m[2])
		}
	}
	return refs
}

// resolveLocalRef resolves a relative asset reference against base and
// keeps it inside the directory, rejecting remote schemes, escapes and
// dotfile segments.
func resolveLocalRef(base, raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	raw = strings.Trim(raw, `"'`)
	if raw == "" || strings.HasPrefix(raw, "#") || strings.HasPrefix(raw, "//") {
		return "", false
	}
	if i := strings.IndexAny(raw, "?#"); i >= 0 {
		raw = raw[:i]
	}
	if raw == "" || strings.Contains(raw, "\\") || schemeRef.MatchString(raw) {
		return "", false
	}
	decoded, err := url.PathUnescape(raw)
	if err != nil {
		return "", false
	}
	raw = decoded
	if strings.HasPrefix(raw, "/") {
		return cleanLocalPath(strings.TrimLeft(raw, "/"))
	}
	rel := path.Clean(path.Join(base, raw))
	if rel == "." || rel == ".." || strings.HasPrefix(rel, "../") {
		return "", false
	}
	return cleanLocalPath(rel)
}

// regularFileBelow reports whether rel names an existing regular file inside
// dir, without following symlinks.
func regularFileBelow(dir, rel string) bool {
	info, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(rel)))
	return err == nil && info.Mode().IsRegular()
}

// readSmallFile reads a file only when it is at most max bytes.
func readSmallFile(path string, max int64) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > max {
		return nil, errors.New("file too large")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, max+1))
}

// ReadHTML opens a local HTML file for reading. Its directory is served
// over loopback, so relative stylesheets, scripts, images and fonts load as
// they do beside the file; remote URLs in it load as usual. Only the assets
// the page statically references are made reachable. A page whose content
// its scripts build is rendered in a hidden window first, like a remote page
// (see Renderer).
func (d *Docs) ReadHTML(ctx context.Context, path string) (FetchedDoc, error) {
	return d.readHTML(ctx, path, nil)
}

// ReadHTMLWithProgress is ReadHTML with progress reports on out: "fetch"
// while the file is read and "render" while a script-built page runs in the
// hidden window. The reader paints them in its thin loading bar.
func (d *Docs) ReadHTMLWithProgress(ctx context.Context, path string, out *mygo.Channel[string]) (FetchedDoc, error) {
	var report func(string)
	if out != nil {
		report = func(stage string) { _ = out.Send(stage) }
	}
	return d.readHTML(ctx, path, report)
}

func (d *Docs) readHTML(ctx context.Context, path string, report func(string)) (FetchedDoc, error) {
	if !filepath.IsAbs(path) {
		return FetchedDoc{}, errors.New("非法路径")
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".html", ".htm":
	default:
		return FetchedDoc{}, errors.New("仅支持 HTML 文件")
	}
	reportProgress(report, progressFetch)
	body, err := readFileLimited(path, fetchLimit)
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 HTML 失败: %w", err)
	}
	dir, name := filepath.Split(path)
	pageURL, err := d.local.registerScoped(dir, name, collectHTMLAssets(dir, name, body))
	if err != nil {
		return FetchedDoc{}, err
	}

	doc := FetchedDoc{
		URL:       pageURL,
		HTML:      string(body),
		Format:    formatHTML,
		Title:     htmlTitle(body),
		LocalPath: path,
	}
	if d.render != nil && needsRender(body, "text/html") {
		reportProgress(report, progressRender)
		rendered, err := d.render.Render(ctx, pageURL)
		if err == nil {
			rendered.LocalPath = path
			return rendered, nil
		}
		if ctx.Err() != nil {
			return FetchedDoc{}, ctx.Err()
		}
		log.Printf("lamplight: rendering %s: %v", path, err)
		doc.RenderError = renderFailureMessage(err)
	}
	return doc, nil
}
