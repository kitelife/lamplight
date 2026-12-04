package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// localAssets serves the directory of a local HTML file to the reader, so
// the page's stylesheets, scripts, images and fonts load from where the
// file keeps them. It listens on the loopback interface only, and every
// opened directory gets an unguessable prefix, so pages of one directory
// cannot read another one the user opened.
type localAssets struct {
	mu    sync.Mutex
	base  string
	roots map[string]localRoot
	// files are single files (a PDF, say) served under their own prefix, so
	// a reader can hand pdf.js a URL and let it fetch ranges lazily instead
	// of carrying the whole document across the bridge.
	files map[string]string
}

// localRoot is one directory served under a prefix.
type localRoot struct {
	dir string
	fs  http.Handler
}

func newLocalAssets() *localAssets {
	return &localAssets{roots: map[string]localRoot{}, files: map[string]string{}}
}

// register serves dir under a new prefix and returns the URL of name in it.
func (l *localAssets) register(dir, name string) (string, error) {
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
	prefix, err := newPrefix()
	if err != nil {
		return "", err
	}
	l.roots[prefix] = localRoot{dir: dir, fs: http.FileServer(http.Dir(dir))}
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

// start listens on loopback and serves registered directories. Called with
// mu held.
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

// serve answers /<prefix>/<relative path> from the directory the prefix
// stands for. A response may be read by the page's origin, which differs
// from this one, so it allows any origin.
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
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Cache-Control", "no-cache")
	// Serve the path below the prefix; http.FileServer cleans it, so ".."
	// cannot leave the directory. Directories are not listed: a page reads
	// the assets it names, not whatever else is beside the file.
	cleaned := path.Clean("/" + rel)
	full := filepath.Join(root.dir, filepath.FromSlash(cleaned))
	if rel, err := filepath.Rel(root.dir, full); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		http.NotFound(w, r)
		return
	}
	if info, err := os.Stat(full); err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	r2 := r.Clone(r.Context())
	r2.URL.Path = cleaned
	root.fs.ServeHTTP(w, r2)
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
	if err != nil || info.IsDir() {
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
	l.mu.Lock()
	root, found := l.roots[prefix]
	l.mu.Unlock()
	if !found {
		return "", false
	}
	full := filepath.Join(root.dir, filepath.FromSlash(path.Clean("/"+rel)))
	if r, err := filepath.Rel(root.dir, full); err != nil || r == ".." || strings.HasPrefix(r, ".."+string(filepath.Separator)) {
		return "", false
	}
	return full, true
}

// newPrefix makes the unguessable path segment of one registered directory.
func newPrefix() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// ReadHTML opens a local HTML file for reading. Its directory is served
// over loopback, so relative stylesheets, scripts, images and fonts load as
// they do beside the file; remote URLs in it load as usual. A page whose
// content its scripts build is rendered in a hidden window first, like a
// remote page (see Renderer).
func (d *Docs) ReadHTML(ctx context.Context, path string) (FetchedDoc, error) {
	if !filepath.IsAbs(path) {
		return FetchedDoc{}, errors.New("非法路径")
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".html", ".htm":
	default:
		return FetchedDoc{}, errors.New("仅支持 HTML 文件")
	}
	body, err := readFileLimited(path, fetchLimit)
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 HTML 失败: %w", err)
	}
	dir, name := filepath.Split(path)
	pageURL, err := d.local.register(dir, name)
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
		rendered, err := d.render.Render(ctx, pageURL)
		if err == nil {
			rendered.LocalPath = path
			return rendered, nil
		}
		log.Printf("lamplight: rendering %s: %v", path, err)
	}
	return doc, nil
}
