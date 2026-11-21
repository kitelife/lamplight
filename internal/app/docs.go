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

// The formats a fetched document can be in. A Markdown document is
// rendered by the reader itself; HTML is shown as it came.
const (
	formatHTML     = "html"
	formatMarkdown = "markdown"
)

// FetchedDoc is a document fetched from the web.
type FetchedDoc struct {
	// URL is the final URL after redirects.
	URL  string `json:"url"`
	HTML string `json:"html"`
	// Format is "html", "markdown" for a Markdown document, whose HTML
	// carries the unrendered source, or "epub" for a joined EPUB book.
	Format string `json:"format"`
	// Title is the document's <title>, if any.
	Title string `json:"title"`
	// LocalPath is the local file a page served for it stands for, "" for
	// a page of the web. It keeps a local page's path in the session even
	// when the page is reached through a link.
	LocalPath string `json:"localPath"`
	// SourceHash identifies the source bytes of a Markdown document, so the
	// page the reader rendered from them can be reused while they are
	// unchanged. "" for HTML.
	SourceHash string `json:"sourceHash"`
}

// pageRenderer loads a page in an offscreen browser window. *Renderer is
// the real one; tests substitute theirs.
type pageRenderer interface {
	Render(context.Context, string) (FetchedDoc, error)
	RenderAccepting(context.Context, string, func(html string) bool) (FetchedDoc, error)
}

// Docs fetches and opens documents for the reader.
type Docs struct {
	settings *Settings
	render   pageRenderer
	local    *localAssets

	mu     sync.Mutex
	client *http.Client
	key    string

	// cacheDir is where rendered Markdown pages are kept; "" uses the
	// application's user data directory. Tests point it at a temp dir.
	cacheDir string
	cacheMu  sync.Mutex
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
		// Cloudflare answers a browser-shaped request with its challenge
		// page. A WebView can run the challenge's script, so give the page
		// a second chance there before reporting the HTTP error.
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusServiceUnavailable {
			challengeBody, _ := io.ReadAll(io.LimitReader(resp.Body, fetchLimit))
			if isCloudflareChallenge(resp.StatusCode, resp.Header, challengeBody) {
				doc, err := d.renderCloudflare(ctx, resp.Request.URL.String())
				if err == nil {
					return doc, nil
				}
				log.Printf("lamplight: cloudflare challenge on %s: %v", resp.Request.URL, err)
				return FetchedDoc{}, fmt.Errorf("抓取失败：站点要求 Cloudflare 人机验证，自动验证未通过（HTTP %s）", resp.Status)
			}
		}
		return FetchedDoc{}, fmt.Errorf("抓取失败: HTTP %s", resp.Status)
	}

	contentType := resp.Header.Get("Content-Type")
	format := formatHTML
	if isMarkdownResponse(resp.Request.URL.Path, contentType) {
		format = formatMarkdown
	}
	var body []byte
	if format == formatMarkdown {
		// Markdown is text by convention in UTF-8, and HTML's charset
		// sniffing would otherwise guess a legacy encoding for an untyped
		// .md file. Read the bytes as they are.
		body, err = io.ReadAll(io.LimitReader(resp.Body, fetchLimit))
	} else {
		var reader io.Reader = io.LimitReader(resp.Body, fetchLimit)
		if r, cerr := charset.NewReader(reader, contentType); cerr == nil {
			reader = r
		}
		body, err = io.ReadAll(reader)
	}
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取响应失败: %w", err)
	}

	doc := FetchedDoc{
		URL:    resp.Request.URL.String(),
		HTML:   string(body),
		Format: format,
		Title:  htmlTitle(body),
	}
	// A page the local assets server serves is a file the reader can open
	// again after a restart: remember which one.
	if d.local != nil {
		if path, ok := d.local.resolve(doc.URL); ok {
			doc.LocalPath = path
		}
	}

	// A Markdown document is source, not a page: the reader parses it, and
	// there is nothing for a browser to render.
	if format == formatMarkdown {
		doc.Title = ""
		doc.SourceHash = sourceHash(body)
		return doc, nil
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

// isCloudflareChallenge reports whether a response is Cloudflare's browser
// challenge rather than the page itself. Current responses mark it with
// cf-mitigated; older ones only carry the challenge page's markers.
func isCloudflareChallenge(status int, header http.Header, body []byte) bool {
	if strings.EqualFold(strings.TrimSpace(header.Get("cf-mitigated")), "challenge") {
		return true
	}
	if !strings.EqualFold(header.Get("Server"), "cloudflare") {
		return false
	}
	if status != http.StatusForbidden && status != http.StatusServiceUnavailable {
		return false
	}
	return isChallengeHTML(string(body))
}

// isChallengeHTML reports whether markup is still Cloudflare's challenge
// page, rather than the page it stood in for.
func isChallengeHTML(html string) bool {
	if html == "" {
		return false
	}
	lower := strings.ToLower(html)
	return strings.Contains(lower, "challenge-platform") ||
		strings.Contains(lower, "cf_chl") ||
		strings.Contains(lower, "enable javascript and cookies") ||
		strings.Contains(lower, "<title>just a moment") ||
		strings.Contains(lower, "<title>attention required")
}

// renderCloudflare loads a challenged page in an offscreen window. The
// first load lets the challenge script run; when the window reads back as
// the challenge page still, a retry reuses the cookies a passed challenge
// left behind. The challenge page itself is never returned as content.
func (d *Docs) renderCloudflare(ctx context.Context, rawURL string) (FetchedDoc, error) {
	if d.render == nil {
		return FetchedDoc{}, errors.New("render: unavailable")
	}
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return FetchedDoc{}, ctx.Err()
			case <-time.After(1500 * time.Millisecond):
			}
		}
		doc, err := d.render.RenderAccepting(ctx, rawURL, func(html string) bool {
			return !isChallengeHTML(html)
		})
		if err != nil {
			lastErr = err
			continue
		}
		return doc, nil
	}
	return FetchedDoc{}, lastErr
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

// OpenDocument asks the user for a readable document and returns its path,
// "" when canceled. Every format the reader knows shares one dialog; the
// reader recognizes the kind from the file it picked.
func (d *Docs) OpenDocument(ctx context.Context) (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  mygo.CallerWindow(ctx),
		Title:   "打开文件",
		Message: "选择要阅读的文档，类型会自动识别",
		Filters: []mygo.FileFilter{
			{Name: "阅读文档", Extensions: []string{"pdf", "epub", "html", "htm", "md", "markdown", "mdown", "mkd"}},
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

// ReadPDF returns the bytes of a PDF file the user picked with OpenDocument.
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
