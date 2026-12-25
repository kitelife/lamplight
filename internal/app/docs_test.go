package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeRenderer stands in for the offscreen window: each call answers with
// the next queued document.
type fakeRenderer struct {
	results []FetchedDoc
	err     error
	calls   int
}

func (f *fakeRenderer) Render(context.Context, string) (FetchedDoc, error) {
	i := f.calls
	f.calls++
	if f.err != nil {
		return FetchedDoc{}, f.err
	}
	if i >= len(f.results) {
		return FetchedDoc{}, errors.New("no more renders")
	}
	return f.results[i], nil
}

func (f *fakeRenderer) RenderAccepting(ctx context.Context, rawURL string, accept func(string) bool) (FetchedDoc, error) {
	doc, err := f.Render(ctx, rawURL)
	if err != nil {
		return FetchedDoc{}, err
	}
	if accept != nil && !accept(doc.HTML) {
		return FetchedDoc{}, errors.New("render: the page did not reach its content")
	}
	return doc, nil
}

const challengePage = `<!doctype html><html><head><title>ACM</title></head><body>
Enable JavaScript and cookies to continue
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>
</body></html>`

func cloudflareChallengeServer(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Server", "cloudflare")
		w.Header().Set("cf-mitigated", "challenge")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, challengePage)
	}))
	t.Cleanup(server.Close)
	return server
}

func TestIsCloudflareChallenge(t *testing.T) {
	header := func(pairs ...string) http.Header {
		h := http.Header{}
		for i := 0; i+1 < len(pairs); i += 2 {
			h.Set(pairs[i], pairs[i+1])
		}
		return h
	}
	cases := []struct {
		name   string
		status int
		header http.Header
		body   string
		want   bool
	}{
		{"mitigated header", http.StatusForbidden, header("cf-mitigated", "challenge"), "", true},
		{"challenge markers", http.StatusForbidden, header("Server", "cloudflare"), challengePage, true},
		{"service unavailable", http.StatusServiceUnavailable, header("Server", "cloudflare"), challengePage, true},
		{"plain forbidden", http.StatusForbidden, header("Server", "cloudflare"), "<h1>Forbidden</h1>", false},
		{"other server", http.StatusForbidden, header("Server", "nginx"), challengePage, false},
		{"served page", http.StatusOK, header("Server", "cloudflare"), challengePage, false},
	}
	for _, c := range cases {
		if got := isCloudflareChallenge(c.status, c.header, []byte(c.body)); got != c.want {
			t.Errorf("%s: isCloudflareChallenge = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestIsChallengeHTML(t *testing.T) {
	for _, html := range []string{
		challengePage,
		`<html><head><title>Just a moment...</title></head></html>`,
		`<html><head><title>Attention Required! | Cloudflare</title></head></html>`,
	} {
		if !isChallengeHTML(html) {
			t.Errorf("challenge page not detected: %q", html)
		}
	}
	if isChallengeHTML(`<html><head><title>Inside vLLM</title></head><body><p>Article</p></body></html>`) {
		t.Error("an article was taken for a challenge page")
	}
}

func TestFetchFallsBackToRenderOnCloudflareChallenge(t *testing.T) {
	server := cloudflareChallengeServer(t)
	render := &fakeRenderer{results: []FetchedDoc{{
		URL:    server.URL + "/doi/10.1145/3807966",
		HTML:   "<html><head><title>Queue</title></head><body><p>Article</p></body></html>",
		Format: formatHTML,
		Title:  "Queue",
	}}}
	docs := &Docs{local: newLocalAssets(), render: render}

	doc, err := docs.Fetch(context.Background(), server.URL+"/doi/10.1145/3807966")
	if err != nil {
		t.Fatal(err)
	}
	if doc.Title != "Queue" || !strings.Contains(doc.HTML, "Article") {
		t.Fatalf("rendered doc = %q %q", doc.Title, doc.HTML)
	}
	if render.calls != 1 {
		t.Fatalf("renderer calls = %d, want 1", render.calls)
	}
}

func TestFetchRejectsChallengePageFromRenderer(t *testing.T) {
	server := cloudflareChallengeServer(t)
	render := &fakeRenderer{results: []FetchedDoc{
		{HTML: `<html><head><title>Just a moment...</title></head></html>`},
		{HTML: `<html><head><title>Attention Required! | Cloudflare</title></head></html>`},
	}}
	docs := &Docs{local: newLocalAssets(), render: render}

	_, err := docs.Fetch(context.Background(), server.URL+"/doi/10.1145/3807966")
	if err == nil || !strings.Contains(err.Error(), "Cloudflare") {
		t.Fatalf("error = %v, want a challenge failure", err)
	}
	if render.calls != 2 {
		t.Fatalf("renderer calls = %d, want 2", render.calls)
	}
}

func TestFetchCachesPages(t *testing.T) {
	var hits int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, "<html><head><title>缓存</title></head><body><p>Article</p></body></html>")
	}))
	t.Cleanup(server.Close)

	docs := newDocs(nil)
	first, err := docs.Fetch(context.Background(), server.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	second, err := docs.Fetch(context.Background(), server.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	if hits != 1 {
		t.Fatalf("server hits = %d, want 1 (second fetch should be cached)", hits)
	}
	if second.Title != first.Title || second.HTML != first.HTML {
		t.Fatal("cached document differs from the fetched one")
	}
}

func TestFetchFreshBypassesCache(t *testing.T) {
	var hits int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, "<html><head><title>版本%d</title></head><body><p>Article</p></body></html>", hits)
	}))
	t.Cleanup(server.Close)

	docs := newDocs(nil)
	first, err := docs.Fetch(context.Background(), server.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := docs.FetchFresh(context.Background(), server.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	if hits != 2 {
		t.Fatalf("server hits = %d, want 2 (fresh fetch should bypass cache)", hits)
	}
	if first.Title == fresh.Title {
		t.Fatalf("fresh fetch returned cached title %q", fresh.Title)
	}
	cached, err := docs.Fetch(context.Background(), server.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	if hits != 2 || cached.Title != fresh.Title {
		t.Fatalf("after fresh fetch: hits = %d, title = %q, want cached %q", hits, cached.Title, fresh.Title)
	}
}

func TestHtmlTitle(t *testing.T) {
	cases := []struct {
		body string
		want string
	}{
		{`<html><head><TITLE>Hello</TITLE></head></html>`, "Hello"},
		{`<html><head><title  lang="zh">  标题  </title></head></html>`, "标题"},
		{`<html><body>no title</body></html>`, ""},
	}
	for _, c := range cases {
		if got := htmlTitle([]byte(c.body)); got != c.want {
			t.Errorf("htmlTitle(%q) = %q, want %q", c.body, got, c.want)
		}
	}
}

func TestFetchReportsProgressStages(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<html><head><title>App</title></head><body>
			<nav>Home Products Pricing Docs Blog About Contact Sign in Get started</nav>
			<div id="root"></div><script src="/bundle.js"></script></body></html>`)
	}))
	t.Cleanup(server.Close)

	render := &fakeRenderer{results: []FetchedDoc{{
		URL:    server.URL + "/app",
		HTML:   "<html><head><title>Built</title></head><body><p>Built by script</p></body></html>",
		Format: formatHTML,
		Title:  "Built",
	}}}
	docs := newDocs(nil)
	docs.render = render

	var stages []string
	doc, err := docs.fetch(context.Background(), server.URL+"/app", false, func(stage string) {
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

func TestFetchReportsRenderFailureAndKeepsShell(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<html><head><title>App</title></head><body>
			<nav>Home Products Pricing Docs Blog About Contact Sign in Get started</nav>
			<div id="root"></div><script src="/bundle.js"></script></body></html>`)
	}))
	t.Cleanup(server.Close)

	render := &fakeRenderer{err: errRenderNoContent}
	docs := newDocs(nil)
	docs.render = render
	doc, err := docs.Fetch(context.Background(), server.URL+"/app")
	if err != nil {
		t.Fatalf("Fetch returned error %v, want the raw shell with RenderError", err)
	}
	if render.calls != 1 {
		t.Fatalf("renderer calls = %d, want 1", render.calls)
	}
	if !strings.Contains(doc.HTML, `id="root"`) {
		t.Fatalf("fallback HTML = %q, want the fetched shell", doc.HTML)
	}
	if doc.RenderError == "" || !strings.Contains(doc.RenderError, "原始内容") {
		t.Fatalf("RenderError = %q, want an explanation", doc.RenderError)
	}
}
