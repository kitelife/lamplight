package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"golang.org/x/net/html/charset"
)

// FetchedDoc is a document fetched from the web.
type FetchedDoc struct {
	// URL is the final URL after redirects.
	URL  string `json:"url"`
	HTML string `json:"html"`
	// Title is the document's <title>, if any.
	Title string `json:"title"`
	// LocalPath is the local file a page served for it stands for, "" for
	// a page of the web. It keeps a local page's path in the session even
	// when the page is reached through a link.
	LocalPath string `json:"localPath"`
}

// Docs fetches and opens documents for the reader.
type Docs struct {
	settings *Settings
	render   *Renderer
	local    *localAssets

	mu     sync.Mutex
	client *http.Client
	key    string
}

func newDocs(settings *Settings) *Docs {
	return &Docs{settings: settings, render: &Renderer{}, local: newLocalAssets()}
}

// httpClient returns a client that follows the page proxy setting, rebuilt
// when that setting changes.
func (d *Docs) httpClient() *http.Client {
	proxy := ProxyConfig{Mode: proxySystem}
	if d.settings != nil {
		if cfg, err := d.settings.Get(); err == nil {
			proxy = cfg.Proxy
		}
	}
	key := proxyKey(proxy)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.client != nil && d.key == key {
		return d.client
	}
	transport := proxyTransport(proxy)
	transport.TLSHandshakeTimeout = 15 * time.Second
	transport.ResponseHeaderTimeout = 30 * time.Second
	d.client = &http.Client{
		Timeout:   45 * time.Second,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("too many redirects")
			}
			return nil
		},
	}
	d.key = key
	return d.client
}

const fetchUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"

const fetchLimit = 32 << 20 // 32 MiB

// Fetch downloads the page at rawURL and returns it as UTF-8 HTML. A page
// that JavaScript builds is rendered in a hidden window first (see
// Renderer), so the reader gets its content rather than an empty shell.
func (d *Docs) Fetch(ctx context.Context, rawURL string) (FetchedDoc, error) {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return FetchedDoc{}, errors.New("请输入合法的 http(s) URL")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return FetchedDoc{}, err
	}
	req.Header.Set("User-Agent", fetchUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,zh-CN;q=0.8")

	resp, err := d.httpClient().Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return FetchedDoc{}, ctx.Err()
		}
		return FetchedDoc{}, fmt.Errorf("抓取失败: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return FetchedDoc{}, fmt.Errorf("抓取失败: HTTP %s", resp.Status)
	}

	contentType := resp.Header.Get("Content-Type")
	r, err := charset.NewReader(io.LimitReader(resp.Body, fetchLimit), contentType)
	if err != nil {
		r = io.LimitReader(resp.Body, fetchLimit)
	}
	body, err := io.ReadAll(r)
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取响应失败: %w", err)
	}

	doc := FetchedDoc{
		URL:   resp.Request.URL.String(),
		HTML:  string(body),
		Title: htmlTitle(body),
	}
	// A page the local assets server serves is a file the reader can open
	// again after a restart: remember which one.
	if d.local != nil {
		if path, ok := d.local.resolve(doc.URL); ok {
			doc.LocalPath = path
		}
	}

	// The fetched page may be a shell that only its scripts fill. Rendering
	// keeps the reader from showing a page of nothing but background.
	if d.render != nil && needsRender(body, contentType) {
		rendered, err := d.render.Render(ctx, doc.URL)
		if err == nil {
			rendered.LocalPath = doc.LocalPath
			return rendered, nil
		}
		log.Printf("lamplight: rendering %s: %v", doc.URL, err)
	}
	return doc, nil
}

// htmlTitle extracts the <title> text of an HTML document.
func htmlTitle(body []byte) string {
	i := indexOfFold(body, "<title")
	if i < 0 {
		return ""
	}
	rest := body[i:]
	if j := indexOfFold(rest, ">"); j >= 0 {
		rest = rest[j+1:]
	}
	if j := indexOfFold(rest, "</title"); j >= 0 {
		rest = rest[:j]
	}
	title := strings.TrimSpace(string(rest))
	if len(title) > 200 {
		title = title[:200]
	}
	return title
}

func indexOfFold(b []byte, s string) int {
	return strings.Index(strings.ToLower(string(b)), strings.ToLower(s))
}

// OpenPDF asks the user for a PDF file and returns its path, "" when canceled.
func (d *Docs) OpenPDF(ctx context.Context) (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  mygo.CallerWindow(ctx),
		Title:   "打开 PDF 文件",
		Message: "选择要阅读的 PDF 文档",
		Filters: []mygo.FileFilter{
			{Name: "PDF 文档", Extensions: []string{"pdf"}},
			{Name: "所有文件", Extensions: []string{"*"}},
		},
	})
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

// ReadPDF returns the bytes of a PDF file the user picked with OpenPDF.
func (d *Docs) ReadPDF(ctx context.Context, path string) ([]byte, error) {
	if !strings.HasPrefix(path, "/") {
		return nil, errors.New("非法路径")
	}
	if !strings.HasSuffix(strings.ToLower(path), ".pdf") {
		return nil, errors.New("仅支持 PDF 文件")
	}
	data, err := readFileLimited(path, 256<<20)
	if err != nil {
		return nil, fmt.Errorf("读取 PDF 失败: %w", err)
	}
	return data, nil
}
