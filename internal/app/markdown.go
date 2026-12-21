package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

// markdownExtensions are the file names a Markdown document goes by.
var markdownExtensions = []string{".md", ".markdown", ".mdown", ".mkd"}

// isMarkdownPath reports whether a path or URL path names a Markdown file.
func isMarkdownPath(path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	for _, candidate := range markdownExtensions {
		if ext == candidate {
			return true
		}
	}
	return false
}

// isMarkdownContentType reports whether a Content-Type belongs to Markdown.
func isMarkdownContentType(contentType string) bool {
	ct := strings.ToLower(contentType)
	return strings.Contains(ct, "text/markdown") ||
		strings.Contains(ct, "text/x-markdown") ||
		strings.Contains(ct, "application/markdown")
}

// isMarkdownResponse decides whether a fetched resource is Markdown: by its
// declared type, or by the address it was reached at, since many servers
// serve .md files as plain text.
func isMarkdownResponse(urlPath, contentType string) bool {
	return isMarkdownContentType(contentType) || isMarkdownPath(urlPath)
}

// ReadMarkdown opens a local Markdown file for reading. Its directory is
// served over loopback, so the images a document references by relative
// path load. The source goes to the reader as is: it renders the Markdown
// into the safe HTML document it shows, with the directory's URL as base.
func (d *Docs) ReadMarkdown(ctx context.Context, path string) (FetchedDoc, error) {
	if !filepath.IsAbs(path) {
		return FetchedDoc{}, errors.New("非法路径")
	}
	if !isMarkdownPath(path) {
		return FetchedDoc{}, errors.New("仅支持 Markdown 文件")
	}
	body, err := readFileLimited(path, fetchLimit)
	if err != nil {
		return FetchedDoc{}, fmt.Errorf("读取 Markdown 失败: %w", err)
	}
	dir, name := filepath.Split(path)
	pageURL, err := d.local.registerScoped(dir, name, collectMarkdownAssets(dir, name, body))
	if err != nil {
		return FetchedDoc{}, err
	}
	return FetchedDoc{
		URL:        pageURL,
		HTML:       string(body),
		Format:     formatMarkdown,
		LocalPath:  path,
		SourceHash: sourceHash(body),
	}, nil
}

// Rendered Markdown pages are kept on disk: drawing one — marked, the
// sanitizer, KaTeX — is the slow part of opening a large document, and the
// reader redraws it only when the source changes. The cache is keyed by the
// document's address and validated by the source hash and a version the
// frontend bumps when its rendering pipeline changes.
const (
	// markdownCacheMax bounds one cached page. A page larger than this is
	// drawn again next time rather than filling the cache.
	markdownCacheMax = 8 << 20
	// markdownCacheFiles bounds how many documents the cache keeps; the
	// least recently written ones go first.
	markdownCacheFiles = 16
)

// markdownCacheEntry is one rendered page and what it was rendered from.
type markdownCacheEntry struct {
	Version string `json:"version"`
	Hash    string `json:"hash"`
	HTML    string `json:"html"`
}

// sourceHash identifies a document's source bytes.
func sourceHash(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// sourceHashReader hashes a document read from a stream, so a large file
// can be identified without reading it into memory first.
func sourceHashReader(r io.Reader) (string, error) {
	h := sha256.New()
	if _, err := io.Copy(h, r); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// markdownCacheDir returns the cache directory, creating it when needed.
func (d *Docs) markdownCacheDir() (string, error) {
	if d.cacheDir != "" {
		return d.cacheDir, os.MkdirAll(d.cacheDir, 0o755)
	}
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return "", err
	}
	dir = filepath.Join(dir, "markdown-cache")
	return dir, os.MkdirAll(dir, 0o755)
}

// markdownCachePath is the file an address's render lives in. Hashing keeps
// arbitrary addresses (paths, URLs) safe as file names.
func markdownCachePath(dir, address string) string {
	sum := sha256.Sum256([]byte(address))
	return filepath.Join(dir, hex.EncodeToString(sum[:])+".json")
}

// GetCachedMarkdown returns the page cached for address when it was rendered
// from the same source and rendering version; "" when there is no such page.
func (d *Docs) GetCachedMarkdown(address, version, hash string) (string, error) {
	if address == "" || version == "" || hash == "" {
		return "", nil
	}
	dir, err := d.markdownCacheDir()
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(markdownCachePath(dir, address))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var entry markdownCacheEntry
	if json.Unmarshal(data, &entry) != nil {
		return "", nil
	}
	if entry.Version != version || entry.Hash != hash || entry.HTML == "" {
		return "", nil
	}
	return entry.HTML, nil
}

// CacheMarkdown stores the page rendered for address. A page too large to
// be worth keeping is skipped without error.
func (d *Docs) CacheMarkdown(address, version, hash, html string) error {
	if address == "" || version == "" || hash == "" || html == "" {
		return nil
	}
	if len(html) > markdownCacheMax {
		return nil
	}
	dir, err := d.markdownCacheDir()
	if err != nil {
		return err
	}
	data, err := json.Marshal(markdownCacheEntry{Version: version, Hash: hash, HTML: html})
	if err != nil {
		return err
	}
	d.cacheMu.Lock()
	defer d.cacheMu.Unlock()
	tmp, err := os.CreateTemp(dir, "render-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), markdownCachePath(dir, address)); err != nil {
		return err
	}
	d.pruneMarkdownCache(dir)
	return nil
}

// pruneMarkdownCache keeps the directory to its file budget, oldest first.
func (d *Docs) pruneMarkdownCache(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type cached struct {
		name string
		mod  time.Time
	}
	files := make([]cached, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		files = append(files, cached{entry.Name(), info.ModTime()})
	}
	if len(files) <= markdownCacheFiles {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.Before(files[j].mod) })
	for _, file := range files[:len(files)-markdownCacheFiles] {
		_ = os.Remove(filepath.Join(dir, file.name))
	}
}
