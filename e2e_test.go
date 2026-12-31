//go:build !js

// E2E drives the real native app: the built frontend, the real Go services
// and the real webview bridge. It needs a desktop session, so it only runs
// with LAMPLIGHT_E2E=1:
//
//	LAMPLIGHT_E2E=1 go test -run TestE2E -v .
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"lamplight/internal/app"
)

var (
	articleURL  string
	llmURL      string
	sessionSvc  *app.Session
	settingsSvc *app.Settings

	llmBodyMu   sync.Mutex
	lastLLMBody string
)

// lastLLMRequest returns the body of the most recent model request.
func lastLLMRequest() string {
	llmBodyMu.Lock()
	defer llmBodyMu.Unlock()
	return lastLLMBody
}

// emptySession is what a test without a restored session starts from; every
// window writes its own session, and the next test must not see it.
const emptySession = `{"version":1,"tabs":[],"active":0}`

const e2eArticle = `<!doctype html>
<html>
<head><title>E2E Article</title></head>
<body>
<h1>E2E Article</h1>
<p>The attention mechanism allows a model to focus on the relevant parts of the input when producing each element of the output.</p>
<p id="target">Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence.</p>
<h2 id="styled">Styled Heading</h2>
<p id="styled-para"><strong>Bold</strong> and <em>italic</em> with <code>code</code> and <a href="/rel">a link</a>.</p>
<ul id="styled-list"><li>First item</li><li>Second item</li></ul>
</body>
</html>`

// e2eJSArticle starts empty and fills its body from a script, as many
// sites do: the reader must render it before saving it.
const e2eJSArticle = `<!doctype html>
<html>
<head><title>E2E Rendered Article</title></head>
<body>
<div id="root"></div>
<script>
setTimeout(function () {
  document.getElementById('root').innerHTML =
    '<h1>Rendered</h1><p id="target">JavaScript filled this paragraph before the reader saved the page.</p>';
}, 300);
</script>
</body>
</html>`

// e2ePicArticle carries pictures in its body: a picture file and an inline
// drawing, each of which a whole-body translation keeps at its marker.
const e2ePicArticle = `<!doctype html>
<html>
<head><title>E2E Pictures</title></head>
<body>
<h1>E2E Pictures</h1>
<p id="target">A paragraph with a picture beside it.</p>
<img src="/pic.png" alt="A picture">
<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="16" fill="#8b7cf8"/></svg>
</body>
</html>`

// markerRE finds the image markers a whole-body translation carries.
var markerRE = regexp.MustCompile(`%%LP-IMG-\d+%%`)

// e2eSSE wraps text into one SSE stream.
func e2eSSE(text string) string {
	return "event: message_start\ndata: {\"type\":\"message_start\"}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":" + strconv.Quote(text) + "}}\n\n" +
		"event: message_stop\ndata: {\"type\":\"message_stop\"}\n"
}

func TestMain(m *testing.M) {
	if os.Getenv("LAMPLIGHT_E2E") == "" {
		fmt.Println("skipping e2e tests; set LAMPLIGHT_E2E=1 to run them in a desktop session")
		os.Exit(0)
	}

	articles := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/pic.png" {
			w.Header().Set("Content-Type", "image/png")
			_ = png.Encode(w, image.NewRGBA(image.Rect(0, 0, 2, 2)))
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if r.URL.Path == "/js" {
			io.WriteString(w, e2eJSArticle)
			return
		}
		if r.URL.Path == "/pic" {
			io.WriteString(w, e2ePicArticle)
			return
		}
		io.WriteString(w, e2eArticle)
	}))
	defer articles.Close()
	articleURL = articles.URL

	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			http.NotFound(w, r)
			return
		}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		llmBodyMu.Lock()
		lastLLMBody = string(body)
		llmBodyMu.Unlock()
		if !strings.Contains(string(body), "Question or instruction") && !strings.Contains(string(body), "Question:") {
			// A whole-document translation answers in Markdown, to prove the
			// card renders it instead of showing the source. It keeps the
			// pictures' markers where the document text had them, so the card
			// must draw each picture at its marker.
			if strings.Contains(string(body), "main article body") {
				var docReq struct {
					Messages []map[string]string `json:"messages"`
				}
				_ = json.Unmarshal(body, &docReq)
				docText := ""
				if len(docReq.Messages) > 0 {
					docText = docReq.Messages[0]["content"]
				}
				pictures := ""
				if markers := strings.Join(markerRE.FindAllString(docText, -1), " "); markers != "" {
					pictures = "\n\n" + markers
				}
				w.Header().Set("Content-Type", "text/event-stream")
				io.WriteString(w, e2eSSE("**正文**翻译：\n\n- 第一段\n- 第二段"+pictures+"\n\n公式 $$c^2 = a^2 + b^2$$"))
				return
			}
			// A selection translation answers in Markdown too, to prove the
			// card renders its emphasis rather than showing the markers.
			w.Header().Set("Content-Type", "text/event-stream")
			io.WriteString(w, e2eSSE("**你好**，世界。"))
			return
		}
		// An ask: answer with Markdown (to exercise rich rendering), with
		// math, a mermaid diagram and an SVG (to prove they render), with
		// raw-HTML vectors (to prove they are sanitized away) and the
		// conversation's turn count (to prove the history rides along).
		var req struct {
			Messages []map[string]string `json:"messages"`
		}
		_ = json.Unmarshal(body, &req)
		// The indented formula is how a reading assistant receives a
		// mis-indented display block: it must render, not show its source.
		text := fmt.Sprintf("**你好**，世界：\n\n- 注意力\n- 序列\n\n勾股定理 $$c^2 = a^2 + b^2$$ 与 $x$，图：\n\n```mermaid\ngraph TD\nA -->|读入 }| B\n```\n\n```svg\n<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"80\" height=\"80\"><circle cx=\"40\" cy=\"40\" r=\"30\" fill=\"#8b7cf8\"/></svg>\n```\n\n写成两个分量：\n\n    $$\n    \\boxed{a+b}\n    $$\n\n（历史 %d 条）\n\n<script>alert(1)</script><img src=x onerror=alert(2)> [x](javascript:alert(3))", len(req.Messages))
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, e2eSSE(text))
	}))
	defer llm.Close()
	llmURL = llm.URL

	if _, err := os.Stat("dist/index.html"); err != nil {
		fmt.Fprintln(os.Stderr, "e2e: dist/ is missing; run: vite build")
		os.Exit(1)
	}
	mygo.SetFrontend(os.DirFS("dist"))

	docs, llmSvc, settings, session, fonts := app.New()
	mygo.Bind(docs)
	mygo.Bind(llmSvc)
	mygo.Bind(settings)
	mygo.Bind(session)
	mygo.Bind(fonts)
	sessionSvc = session

	mygo.App.OnWindowAllClosed(func() {})

	code := 1
	mygo.App.WhenReady(func() {
		go func() {
			// A session an earlier run left behind would replace the start
			// view the tests begin with.
			if err := session.Save(emptySession); err != nil {
				fmt.Fprintln(os.Stderr, "e2e: clearing the session:", err)
			}
			// A complete provider, so translate works without the settings UI.
			if err := settings.Save(app.Config{
				Providers: []app.Provider{{
					Name: "e2e-mock", BaseURL: llmURL, Token: "e2e-token", Model: "e2e-model",
				}},
				ActiveIndex: 0,
			}); err != nil {
				fmt.Fprintln(os.Stderr, "e2e: saving settings:", err)
			}
			code = m.Run()
			mygo.App.Quit()
		}()
	})
	if err := mygo.App.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(code)
}

// waitFor polls the page until expr is true, then returns.
func waitFor(t testing.TB, p *mygo.Page, expr string) {
	t.Helper()
	deadline := time.Now().Add(45 * time.Second)
	check := "!!(" + expr + ")"
	var lastErr error
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		v, err := p.EvalContext(ctx, check)
		cancel()
		lastErr = err
		if err == nil && v == true {
			return
		}
		if time.Now().After(deadline) {
			state, _ := p.EvalContext(context.Background(), "location.href + ' | ' + document.readyState")
			errs, _ := p.EvalContext(context.Background(), "(window.__errs||[]).join(' // ')")
			dump, _ := p.EvalContext(context.Background(), `(() => {
				const lp = JSON.stringify(window.__lp || null);
				const hit = window.__hit || '?';
				const probe = window.__probe === undefined ? '?' : window.__probe;
				const f = document.querySelector('iframe');
				if (!f) return 'dump: no iframe; lp=' + lp + '; hit=' + hit;
				let d = null, access = 'ok';
				try { d = f.contentDocument } catch (e) { access = 'threw: ' + e }
				if (!d) return 'dump: iframe ' + access + ', doc ' + String(d) + '; sandbox=' + f.getAttribute('sandbox') + '; lpReady=' + (f.dataset.lpReady || 'none') + '; lp=' + lp + '; hit=' + hit + '; probe=' + probe;
				const sel = f.contentWindow && f.contentWindow.getSelection();
				const r = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
				return 'dump: iframe ' + access + '; readyState=' + d.readyState +
					'; sandbox=' + f.getAttribute('sandbox') + '; lpReady=' + (f.dataset.lpReady || 'none') +
					'; base=' + !!d.querySelector('base[href]') + '; target=' + !!d.getElementById('target') +
					'; relay=' + !!d.querySelector('script') +
					'; sel collapsed=' + (sel ? sel.isCollapsed : 'n/a') + ', ranges=' + (sel ? sel.rangeCount : -1) +
					', text=' + (sel ? JSON.stringify(sel.toString().slice(0, 30)) : 'n/a') +
					', rect=' + (r ? (r.width + 'x' + r.height) : 'n/a') +
					'; lp=' + lp + '; hit=' + hit + '; probe=' + probe;
			})()`)
			t.Fatalf("e2e: %s never became true; page: %v; errors: %v; %v; last err: %v", expr, state, errs, dump, lastErr)
		}
		time.Sleep(30 * time.Millisecond)
	}
}

// eval runs a script in the page and fails the test on error.
func eval(t testing.TB, p *mygo.Page, code string) {
	t.Helper()
	if _, err := p.Eval(code); err != nil {
		t.Fatalf("e2e: eval failed: %v: %s", err, code)
	}
}

// pageErrors returns the errors the page collected.
func pageErrors(t testing.TB, p *mygo.Page) string {
	t.Helper()
	s, err := mygo.EvalAs[string](p, "(window.__errs||[]).join(' // ')")
	if err != nil {
		return "could not read page errors: " + err.Error()
	}
	return s
}

// newE2EWindow opens a window with no stored session, so a test starts at
// the start view whatever an earlier test left behind.
func newE2EWindow(t *testing.T) *mygo.Window {
	t.Helper()
	return newE2EWindowWithSession(t, emptySession)
}

// newE2EWindowWithSession opens a window that restores session on load.
func newE2EWindowWithSession(t *testing.T, session string) *mygo.Window {
	t.Helper()
	if err := sessionSvc.Save(session); err != nil {
		t.Fatalf("e2e: saving the session: %v", err)
	}
	w := mygo.NewWindow(mygo.WindowOptions{
		URL: "/",
		// Hidden: the test drives the page through Eval, no user needs it.
		Hidden: true,
		Title:  "lamplight-e2e",
		Page:   mygo.PageOptions{BackgroundThrottling: mygo.ThrottlingOff},
	})
	t.Cleanup(w.Destroy)
	p := w.Page()

	// Collect page errors as soon as the page answers, before driving it.
	waitFor(t, p, `document.readyState === 'complete' || document.readyState === 'interactive'`)
	eval(t, p, `window.__errs = [];
		window.addEventListener('error', e => __errs.push('error: ' + e.message + ' @ ' + (e.filename||'') + ':' + e.lineno));
		window.addEventListener('unhandledrejection', e => __errs.push('rejection: ' + String((e.reason && e.reason.message) || e.reason)));`)
	return w
}

// clickButton clicks the first button whose trimmed text equals text, with
// the full pointer and mouse event sequence a real press produces. It also
// records what elementFromPoint finds at the button's center, so a
// hit-testing failure (the click landing on the iframe below) shows up in
// the waitFor dump.
func clickButton(t testing.TB, p *mygo.Page, text string) {
	t.Helper()
	eval(t, p, fmt.Sprintf(`(() => {
		const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === %q);
		if (!btn) throw new Error('button not found: ' + %q);
		const r = btn.getBoundingClientRect();
		const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
		const hit = document.elementFromPoint(cx, cy);
		window.__hit = hit ? hit.tagName + '.' + String(hit.className) : 'none';
		const o = {bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy};
		const po = {...o, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0};
		btn.dispatchEvent(new PointerEvent('pointerdown', po));
		btn.dispatchEvent(new MouseEvent('mousedown', o));
		btn.dispatchEvent(new PointerEvent('pointerup', po));
		btn.dispatchEvent(new MouseEvent('mouseup', o));
		btn.dispatchEvent(new MouseEvent('click', o));
	})()`, text, text))
}

// e2eFrameReady reports when the reader iframe is wired and its document
// has the test target paragraph.
func e2eFrameReady(targetSel string) string {
	return fmt.Sprintf(`(() => {
		const f = document.querySelector('iframe');
		return !!f && f.dataset.lpReady === '1' && !!f.contentDocument && !!f.contentDocument.querySelector(%q);
	})()`, targetSel)
}

// e2eProbe measures whether this engine delivers events dispatched inside a
// sandboxed srcdoc frame to listeners the parent attached to its document —
// WebKit does not, which is why the page relays its events itself. The
// result lands in the waitFor dump as probe=.
func e2eProbe(t testing.TB, p *mygo.Page) {
	t.Helper()
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument;
		let n = 0;
		const probe = () => n++;
		d.addEventListener('lp-probe', probe);
		d.body.dispatchEvent(new f.contentWindow.Event('lp-probe', {bubbles: true}));
		d.removeEventListener('lp-probe', probe);
		window.__probe = n;
	})()`)
}

// TestE2EReadTranslate drives the whole reading flow of the real app:
// open a page, select a paragraph, translate it, and watch the answer
// stream into the results pane while the source is marked in the page.
func TestE2EReadTranslate(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	// The start view is up.
	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)

	// Open the article.
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))

	// The iframe is up and wired.
	waitFor(t, p, e2eFrameReady("#target"))
	e2eProbe(t, p)

	// Select the target paragraph.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.getElementById('target');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)

	// The selection toolbar shows.
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)

	// Translate.
	clickButton(t, p, "翻译")

	// The results pane opens with a card, the answer streams in.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && /你好，世界。/.test(card.innerText);
	})()`)

	// The source is marked in the page.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelectorAll('mark.lp-mark').length >= 1`)

	// The stream finished.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && /世界。/.test(card.innerText);
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ESelectionMarkup translates a selection that carries a heading,
// emphasis, code and a list: the model must receive that structure as
// Markdown, and the card must render the translated emphasis.
func TestE2ESelectionMarkup(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("#styled"))
	e2eProbe(t, p)

	// Select the styled section as one range: a heading, a formatted
	// paragraph and a list.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const start = d.getElementById('styled');
		const end = d.getElementById('styled-list');
		const range = d.createRange();
		range.setStart(start, 0);
		range.setEnd(end, end.childNodes.length);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		end.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)
	clickButton(t, p, "翻译")

	// The translated emphasis renders, not its Markdown markers.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		const strong = card && card.querySelector('[data-lp-rich] strong');
		return !!strong && strong.textContent.indexOf('你好') >= 0;
	})()`)

	body := lastLLMRequest()
	for _, want := range []string{
		"## Styled Heading",
		"**Bold**",
		"*italic*",
		"`code`",
		"- First item",
		articleURL + "/rel",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("translation request misses %q: %s", want, body)
		}
	}

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERenderedPage opens a page whose body a script fills: the reader
// must load it in a hidden window first, then show the rendered content.
func TestE2ERenderedPage(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL+"/js"))

	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('iframe').contentDocument.getElementById('target').innerText.indexOf('JavaScript') >= 0`)

	// The script tag that built the page is gone from the saved copy; only
	// the relay script remains.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelectorAll('script').length === 1`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ELocalHTML opens a local HTML file whose stylesheet sits beside
// it: the reader must serve that directory so the page keeps its styles.
// Its KaTeX script is stripped like every other one, so the reader itself
// must render the formulas it leaves behind.
func TestE2ELocalHTML(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	dir := t.TempDir()
	page := filepath.Join(dir, "local.html")
	if err := os.WriteFile(page, []byte(`<!doctype html>
<html>
<head>
<title>Local Doc</title>
<link rel="stylesheet" href="style.css">
<script defer src="katex/katex.min.js"></script>
<script>
window.MathJax = { tex: { macros: { bc: ["{\\color{my-blue} #1}", 1], v: "\\mathbf{v}" } } };
MathJax.Extension["TeX/color"].colors["my-blue"] = '#306693';
</script>
</head>
<body>
<p id="target">A local paragraph with its own stylesheet.</p>
<p id="math">Pythagoras: $a^2 + b^2 = c^2$.</p>
<p id="macro">Page macro: $\v_\bc{t}$.</p>
</body>
</html>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "style.css"), []byte(`#target { color: rgb(1, 2, 3) }`), 0o644); err != nil {
		t.Fatal(err)
	}

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, page))

	waitFor(t, p, e2eFrameReady("#target"))
	// The local stylesheet loaded through the loopback directory server.
	waitFor(t, p, `getComputedStyle(document.querySelector('iframe').contentDocument.getElementById('target')).color === 'rgb(1, 2, 3)'`)
	// The formula is KaTeX markup, not the raw LaTeX the page was saved with.
	waitFor(t, p, `(() => {
		const m = document.querySelector('iframe').contentDocument.getElementById('math');
		return !!m && !!m.querySelector('.katex') && !m.innerText.includes('$');
	})()`)
	// The page's own TeX macro, defined in a script the reader strips, still
	// reaches KaTeX from the saved configuration instead of erroring in red.
	waitFor(t, p, `(() => {
		const m = document.querySelector('iframe').contentDocument.getElementById('macro');
		return !!m && !!m.querySelector('.katex') && !m.querySelector('.katex-error');
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EMarkdown opens a local Markdown file: the reader must render it
// into an HTML document (headings, lists, math), and selecting its text must
// behave like selecting text on any page.
func TestE2EMarkdown(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	dir := t.TempDir()
	notes := filepath.Join(dir, "notes.md")
	source := `# Markdown Notes

A contents entry: [jump to the notes](#markdown-notes).

<p id="target">A Markdown paragraph with a formula $a^2 + b^2 = c^2$.</p>

Escaped brackets stay text: **\[UPDATE\]**, { a\[0\]++; } and \[0\].

- first item
- second item

> [!warning] Read this
> A callout is a quote with a marker.
> Its body keeps the line breaks it is written with.
>
> - its body is Markdown

> [!tip]- Folded
> Hidden until opened.

> [!note] Inline ` + "`Read | Write`" + ` in the head
> The head stays one inline flow.

` + "```dot\ndigraph G { a -> b; }\n```\n" +
		// A display formula laid out over two lines, with the underscores and
		// spacing commands Markdown would otherwise eat.
		"$$\no_t=\\sum_{j=0}^{L_t-1}\\alpha_{tj}\\,v_j,\n\\qquad j'=\\arg\\max_j s_{tj}\n$$\n" +
		"```go\nfunc main() {\n\treturn\n}\n```\n"
	if err := os.WriteFile(notes, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, notes))

	waitFor(t, p, e2eFrameReady("#target"))
	// The tab wears the file's name, not the document's first heading.
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'notes')`)
	// A right-click on the tab opens a menu that renames it; the file keeps
	// its own name.
	eval(t, p, `(() => {
		const title = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'notes');
		const item = title.closest('[data-kind]');
		const r = item.getBoundingClientRect();
		item.dispatchEvent(new MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 8,
		}));
	})()`)
	waitFor(t, p, `document.querySelector('[role="menu"]') !== null`)
	clickButton(t, p, "重命名")
	waitFor(t, p, `document.querySelector('input[aria-label="重命名标签页"]') !== null`)
	eval(t, p, `(() => {
		const input = document.querySelector('input[aria-label="重命名标签页"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, '我的笔记');
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '我的笔记')`)
	if got, err := os.ReadFile(notes); err != nil || !strings.Contains(string(got), "# Markdown Notes") {
		t.Fatalf("renaming a tab changed its file: %v %q", err, got)
	}
	// The source was rendered: a heading, a list, no literal Markdown.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const h1 = d.querySelector('article h1');
		return !!h1 && h1.innerText.trim() === 'Markdown Notes' &&
			d.querySelectorAll('article li').length === 2 &&
			d.body.innerText.indexOf('# Markdown') < 0;
	})()`)
	// A heading carries the id a GitHub-style anchor names, so the
	// document's own table of contents can reach it instead of navigating
	// the frame to the Markdown source.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('article h1').id === 'markdown-notes'`)
	eval(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const a = [...d.querySelectorAll('article a')].find(el => el.innerText.trim() === 'jump to the notes');
		a.dispatchEvent(new d.defaultView.MouseEvent('click', {bubbles: true, cancelable: true}));
	})()`)
	waitFor(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument;
		return !!d && !!d.querySelector('article h1') && d.body.innerText.indexOf('# Markdown') < 0;
	})()`)
	// An Obsidian callout becomes its card: the marker is gone, the head
	// carries the title, and the body is ordinary Markdown. Obsidian draws
	// one source line as one line, so the body keeps its line break.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const card = d.querySelector('article .lpCallout[data-callout="warning"]');
		return !!card &&
			card.querySelector('.lpCalloutTitle').innerText.trim() === 'Read this' &&
			card.querySelectorAll('.lpCalloutBody p br').length === 1 &&
			card.querySelectorAll('.lpCalloutBody li').length === 1 &&
			d.body.innerText.indexOf('[!warning]') < 0;
	})()`)
	// A `-` after the marker folds the callout: its body is closed at first.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const card = d.querySelector('article details.lpCallout[data-callout="tip"]');
		const body = card && card.querySelector('.lpCalloutBody');
		return !!card && !card.open && body.getClientRects().length === 0;
	})()`)
	// An inline code span in the head stays part of the text: the head is a
	// flex row, so the whole title must be one item — otherwise every text
	// run and code span becomes its own flex item and one written line is
	// laid out as detached columns. The kind's icon stays a vector SVG, not
	// a rasterized diagram image.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const card = d.querySelector('article .lpCallout[data-callout="note"]');
		const head = card && card.querySelector('.lpCalloutTitle .lpCalloutTitleText');
		const code = head && head.querySelector('code');
		const icon = card && card.querySelector('.lpCalloutTitle > svg.lpCalloutIcon');
		return !!icon && !!code && code.parentElement === head &&
			head.innerText.trim() === 'Inline Read | Write in the head';
	})()`)
	// The formula is KaTeX markup, not the raw LaTeX.
	waitFor(t, p, `(() => {
		const t = document.querySelector('iframe').contentDocument.getElementById('target');
		return !!t && !!t.querySelector('.katex') && !t.innerText.includes('$');
	})()`)
	// A display formula survives Markdown's inline rules — underscores and
	// spacing commands included — and renders as one block.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const blocks = d.querySelectorAll('article .katex-display');
		const text = d.body.innerText;
		return blocks.length === 1 && !text.includes('$$') &&
			!text.includes('\\alpha') && text.includes('arg');
	})()`)
	// Markdown's `\[` escape is a literal bracket, not a display formula:
	// escaped brackets in prose keep their text and never reach KaTeX.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const para = [...d.querySelectorAll('article p')]
			.find(el => el.innerText.includes('Escaped brackets stay text'));
		return !!para &&
			para.innerText.includes('[UPDATE]') &&
			para.innerText.includes('a[0]++') &&
			para.innerText.includes('and [0].') &&
			!para.querySelector('.katex') &&
			!para.innerText.includes('\\');
	})()`)
	// A ```dot fence becomes the SVG Graphviz draws, not its source.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		const box = d.querySelector('.lpGraphviz');
		return !!box && !!box.querySelector('svg') && !box.querySelector('pre');
	})()`)
	// A fenced code block is Prism-highlighted, like an answer's.
	waitFor(t, p, `(() => {
		const d = document.querySelector('iframe').contentDocument;
		return !!d.querySelector('pre > code.language-go .token.keyword');
	})()`)

	// Selecting the rendered text raises the reader's toolbar.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.getElementById('target');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)
	clickButton(t, p, "翻译")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && /你好，世界。/.test(card.innerText);
	})()`)
	// The source is marked in the rendered document.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERestoredSession starts from a session saved by an earlier run: the
// document reloads from its URL and the result, with its mark, comes back.
func TestE2ERestoredSession(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	session := fmt.Sprintf(`{"version":1,"active":0,"tabs":[{"kind":"html","title":"E2E Article","url":%q,"source":"web","split":true,"splitWidth":440,"results":[{"id":9001,"kind":"translate","sourceText":%q,"content":"自注意力：同一序列不同位置之间的关系。","status":"done"}]}]}`, articleURL, text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, e2eFrameReady("#target"))
	// The saved result card came back, folded by default.
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	waitFor(t, p, `document.querySelector('article').innerText.indexOf('自注意力') < 0`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('自注意力') >= 0;
	})()`)
	// The mark was found again in the reloaded page.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id="9001"]') !== null`)

	// Fold the card again, then click its mark: the card opens for the reader.
	eval(t, p, `document.querySelector('article button[aria-expanded="true"]').click()`)
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const m = f.contentDocument.querySelector('mark.lp-mark[data-lp-id="9001"]');
		m.dispatchEvent(new f.contentWindow.MouseEvent('click', {bubbles: true}));
	})()`)
	waitFor(t, p, `document.querySelector('article button[aria-expanded="true"]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERecentDocument opens the home page with a saved recent document:
// the list shows it, and a click brings back the document, its result and
// its mark.
func TestE2ERecentDocument(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[{"kind":"html","title":"E2E Article","url":%q,"source":"web","split":true,"splitWidth":440,"updatedAt":%d,"results":[{"id":9002,"kind":"translate","sourceText":%q,"content":"最近阅读的内容。","status":"done"}]}]}`, articleURL, time.Now().UnixMilli(), text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	// The home page lists the document.
	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.indexOf('E2E Article') >= 0)`)

	// Clicking it opens the document with its context.
	eval(t, p, `[...document.querySelectorAll('button')].find(b => b.textContent.indexOf('E2E Article') >= 0).click()`)
	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('最近阅读的内容') >= 0;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERecentKeepsOldContext checks that a document keeps its results no
// matter how long ago it was read: results are stored per document, not
// dropped from the history after a few entries.
func TestE2ERecentKeepsOldContext(t *testing.T) {
	const count = 25
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence."
	base := time.Now().Add(-time.Duration(count) * time.Hour).UnixMilli()
	entries := make([]string, count)
	for i := 0; i < count; i++ {
		entries[i] = fmt.Sprintf(
			`{"kind":"html","title":"Doc %d","url":%q,"source":"web","split":true,"splitWidth":440,"updatedAt":%d,"results":[{"id":%d,"kind":"translate","sourceText":%q,"content":%q,"status":"done"}]}`,
			i+1, fmt.Sprintf("%s/doc-%d", articleURL, i), base+int64(i)*1000, 9100+i, text,
			fmt.Sprintf("第%d篇的历史内容。", i+1))
	}
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[%s]}`, strings.Join(entries, ","))
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, `document.querySelector('button[aria-label="阅读历史"]').click()`)
	waitFor(t, p, fmt.Sprintf(`document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]').length === %d`, count))

	// The oldest entry still opens with the translation it was saved with.
	eval(t, p, `(() => {
		const items = document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]');
		items[items.length - 1].click();
	})()`)
	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('第1篇的历史内容') >= 0;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERecentRemoval clears an unopened document from the home list and
// the history panel.
func TestE2ERecentRemoval(t *testing.T) {
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[{"kind":"html","title":"E2E Removable","url":%q,"source":"web","split":false,"splitWidth":440,"updatedAt":%d,"results":[]}]}`,
		articleURL, time.Now().UnixMilli())
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.indexOf('E2E Removable') >= 0)`)
	waitFor(t, p, `document.querySelector('button[aria-label="从最近阅读中移除"]') !== null`)
	eval(t, p, `document.querySelector('button[aria-label="从最近阅读中移除"]').click()`)
	waitFor(t, p, `!document.body.innerText.includes('最近阅读')`)

	// The history panel shares the list and is empty too.
	eval(t, p, `document.querySelector('button[aria-label="阅读历史"]').click()`)
	waitFor(t, p, `(() => {
		const panel = document.querySelector('aside[aria-label="阅读历史"]');
		return !!panel && panel.innerText.indexOf('还没有阅读记录') >= 0;
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EAnthology collects the open document from its tab menu, shows it
// in the anthology page and takes it out again.
func TestE2EAnthology(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("#target"))

	openMenu := `(() => {
		const title = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'E2E Article');
		const item = title.closest('[data-kind]');
		const r = item.getBoundingClientRect();
		item.dispatchEvent(new MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 8,
		}));
	})()`
	openAnthology := `document.querySelector('button[aria-label="文选"]').click()`

	// The tab's menu offers collecting the document, with optional labels.
	eval(t, p, openMenu)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim() === '收藏…')`)
	clickButton(t, p, "收藏…")
	waitFor(t, p, `document.querySelector('input[aria-label="文档标签"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档标签"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
	})()`, "AI 论文"))
	clickButton(t, p, "收藏")
	waitFor(t, p, `document.querySelector('input[aria-label="文档标签"]') === null`)
	waitFor(t, p, `document.querySelector('[role="menu"]') === null`)

	// The anthology page lists it with its labels.
	eval(t, p, openAnthology)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"]') !== null`)
	waitFor(t, p, `(() => {
		const item = document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]');
		const page = document.querySelector('section[aria-label="文选"]');
		return !!item && item.textContent.indexOf('E2E Article') >= 0 &&
			!!page && page.innerText.indexOf('AI') >= 0 && page.innerText.indexOf('论文') >= 0;
	})()`)

	// × takes it out of the anthology, leaving the empty page.
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[aria-label="取消收藏"]').click()`)
	waitFor(t, p, `(() => {
		const page = document.querySelector('section[aria-label="文选"]');
		return !!page && page.innerText.indexOf('还没有收藏的文档') >= 0 &&
			page.querySelector('button[aria-label="取消收藏"]') === null;
	})()`)

	// Closing the page returns to the document; collecting again works.
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[aria-label="关闭文选"]').click()`)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"]') === null`)
	eval(t, p, openMenu)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim() === '收藏…')`)
	clickButton(t, p, "收藏…")
	waitFor(t, p, `document.querySelector('input[aria-label="文档标签"]')`)
	clickButton(t, p, "收藏")
	waitFor(t, p, `document.querySelector('input[aria-label="文档标签"]') === null`)
	waitFor(t, p, `document.querySelector('[role="menu"]') === null`)
	eval(t, p, openAnthology)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]') !== null`)
	// Clicking the collected document opens it and puts the page away.
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]').click()`)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"]') === null`)
	waitFor(t, p, e2eFrameReady("#target"))

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EAnthologyKeepsResults reopens a collected document from the
// anthology and finds the reading assistant card and its mark again.
func TestE2EAnthologyKeepsResults(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"favorites":[{"kind":"html","title":"E2E Collected","url":%q,"source":"web","split":true,"splitWidth":440,"zoom":1,"favoritedAt":%d,"results":[{"id":9101,"kind":"translate","sourceText":%q,"content":"收藏时的翻译。","status":"done"}]}]}`,
		articleURL, time.Now().UnixMilli(), text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('button[aria-label="文选"]')`)
	eval(t, p, `document.querySelector('button[aria-label="文选"]').click()`)
	waitFor(t, p, `(() => {
		const item = document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]');
		return !!item && item.textContent.indexOf('E2E Collected') >= 0 && item.textContent.indexOf('1 条结果') >= 0;
	})()`)

	// Opening it restores the document, the folded card, its answer and mark.
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]').click()`)
	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('收藏时的翻译。') >= 0;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EAnthologyFiltersByTagAndTitle seeds collected documents with labels,
// then filters them by a label, searches their titles and relabels one.
func TestE2EAnthologyFiltersByTagAndTitle(t *testing.T) {
	now := time.Now().UnixMilli()
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"favorites":[
		{"kind":"html","title":"Attention Is All You Need","url":%q,"source":"web","split":true,"splitWidth":440,"zoom":1,"favoritedAt":%d,"tags":["AI","论文"]},
		{"kind":"html","title":"Transformer Notes","url":%q,"source":"web","split":true,"splitWidth":440,"zoom":1,"favoritedAt":%d,"tags":["AI","笔记"]},
		{"kind":"html","title":"Cooking at Home","url":%q,"source":"web","split":true,"splitWidth":440,"zoom":1,"favoritedAt":%d,"tags":["生活"]}
	]}`, articleURL+"?attention", now, articleURL+"?notes", now-1000, articleURL+"?cooking", now-2000)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('button[aria-label="文选"]')`)
	eval(t, p, `document.querySelector('button[aria-label="文选"]').click()`)
	countItems := `document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-item]').length`
	waitFor(t, p, countItems+` === 3`)

	// Every collected document shows the labels it carries.
	waitFor(t, p, `document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-item-tag]').length === 5`)

	// A label chip filters the list down to its documents.
	eval(t, p, `[...document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-tag]')].find(b => b.textContent.indexOf('AI') === 0).click()`)
	waitFor(t, p, countItems+` === 2`)
	waitFor(t, p, `(() => {
		const names = [...document.querySelectorAll('section[aria-label="文选"] span')].map(n => n.textContent);
		return names.indexOf('Attention Is All You Need') >= 0 && names.indexOf('Transformer Notes') >= 0 && names.indexOf('Cooking at Home') < 0;
	})()`)

	// "全部" clears the label filter.
	eval(t, p, `[...document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-tag]')].find(b => b.textContent.indexOf('全部') === 0).click()`)
	waitFor(t, p, countItems+` === 3`)

	// Search narrows the list by title.
	waitFor(t, p, `document.querySelector('section[aria-label="文选"] input[aria-label="搜索收藏文档"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('section[aria-label="文选"] input[aria-label="搜索收藏文档"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
	})()`, "trans"))
	waitFor(t, p, countItems+` === 1`)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]').textContent.indexOf('Transformer Notes') >= 0`)

	// Clearing the search restores every document.
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[aria-label="清除搜索"]').click()`)
	waitFor(t, p, countItems+` === 3`)

	// A label on the row itself also filters.
	eval(t, p, `[...document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-item-tag]')].find(b => b.textContent.trim() === '生活').click()`)
	waitFor(t, p, countItems+` === 1`)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]').textContent.indexOf('Cooking at Home') >= 0`)

	// A search with no matches explains the miss.
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('section[aria-label="文选"] input[aria-label="搜索收藏文档"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
	})()`, "zzz"))
	waitFor(t, p, countItems+` === 0`)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"]').innerText.indexOf('没有匹配的收藏文档') >= 0`)

	// Editing the labels of a collected document offers them as a filter.
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[aria-label="清除搜索"]').click()`)
	waitFor(t, p, countItems+` === 1`)
	eval(t, p, `[...document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-item-tag]')].find(b => b.textContent.trim() === '生活').click()`)
	waitFor(t, p, countItems+` === 3`)
	eval(t, p, `document.querySelector('section[aria-label="文选"] button[aria-label="编辑标签"]').click()`)
	waitFor(t, p, `document.querySelector('input[aria-label="文档标签"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档标签"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
	})()`, "AI 精选"))
	clickButton(t, p, "保存")
	waitFor(t, p, `document.querySelector('input[aria-label="文档标签"]') === null`)
	waitFor(t, p, `[...document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-tag]')].some(b => b.textContent.indexOf('精选') === 0)`)
	eval(t, p, `[...document.querySelectorAll('section[aria-label="文选"] button[data-lp-anthology-tag]')].find(b => b.textContent.indexOf('精选') === 0).click()`)
	waitFor(t, p, countItems+` === 1`)
	waitFor(t, p, `document.querySelector('section[aria-label="文选"] button[data-lp-anthology-item]').textContent.indexOf('Attention Is All You Need') >= 0`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EAgentCLIEngine switches the answer engine to a fake Agent CLI and
// drives both Translate and Ask through it.
func TestE2EAgentCLIEngine(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake CLI is a shell script")
	}
	script := filepath.Join(t.TempDir(), "agentcli")
	body := `#!/bin/sh
case "$*" in
  *"Question or instruction"*)
    echo '{"type":"text_delta","delta":"来自 Agent CLI 的回答。"}'
    ;;
  *)
    echo '{"type":"text_delta","delta":"来自 Agent CLI 的译文。"}'
    ;;
esac
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("writing the fake CLI: %v", err)
	}
	if err := settingsSvc.Save(app.Config{
		Engine:   app.EngineAgentCLI,
		AgentCLI: app.AgentCLIConfig{Command: script, ExtraArgs: "run --format json"},
	}); err != nil {
		t.Fatalf("saving Agent CLI settings: %v", err)
	}
	t.Cleanup(func() {
		_ = settingsSvc.Save(app.Config{
			Providers: []app.Provider{{
				Name: "e2e-mock", BaseURL: llmURL, Token: "e2e-token", Model: "e2e-model",
			}},
			ActiveIndex: 0,
		})
	})

	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Translate through the CLI.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)
	clickButton(t, p, "翻译")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		return !!card && card.innerText.indexOf('来自 Agent CLI 的译文') >= 0;
	})()`)

	// Ask through the CLI, with the conversation in the prompt.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Ask'))`)
	clickButton(t, p, "Ask…")
	waitFor(t, p, `!!document.querySelector('textarea')`)
	eval(t, p, `(() => {
		const ta = document.querySelector('textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '解释一下');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "提交")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="ask"]');
		return !!card && card.innerText.indexOf('来自 Agent CLI 的回答') >= 0;
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EDocumentMenu right-clicks a document, translates its whole body and
// asks a question about it through the same menu.
func TestE2EDocumentMenu(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Right-click the article body: the document menu offers whole-body actions.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		d.querySelector('p').dispatchEvent(new w.MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: 20, clientY: 20,
		}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim() === '正文翻译')`)
	clickButton(t, p, "正文翻译")

	// The whole body becomes one document-scoped card, with its Markdown
	// rendered as HTML.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		if (!card) return false;
		if (card.innerText.indexOf('正文翻译') < 0) return false;
		if (!/正文 · \d+ 字/.test(card.innerText)) return false;
		const rich = card.querySelector('[data-lp-rich]');
		return !!rich && !!rich.querySelector('strong') && !!rich.querySelector('.katex');
	})()`)

	// The body markup carries each heading's level, so the model can keep
	// subheadings distinct in its translation.
	docBody := lastLLMRequest()
	for _, want := range []string{"# E2E Article", "## Styled Heading"} {
		if !strings.Contains(docBody, want) {
			t.Errorf("document translation misses heading %q: %s", want, docBody)
		}
	}

	// A result collapses and expands from its header.
	eval(t, p, `document.querySelector('article[data-lp-kind="translate"] button[aria-expanded="true"]').click()`)
	waitFor(t, p, `!document.querySelector('article[data-lp-kind="translate"] [data-lp-rich]')`)
	eval(t, p, `document.querySelector('article[data-lp-kind="translate"] button[aria-expanded="false"]').click()`)
	waitFor(t, p, `!!document.querySelector('article[data-lp-kind="translate"] [data-lp-rich]')`)

	// Ask about the same body: the question goes with the document text.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		d.querySelector('p').dispatchEvent(new w.MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: 20, clientY: 20,
		}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim().startsWith('正文问答'))`)
	clickButton(t, p, "正文问答…")
	waitFor(t, p, `document.querySelector('[role="menu"] textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('[role="menu"] textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '这篇文章讲什么？');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "提交")

	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="ask"]');
		return !!card && card.innerText.indexOf('正文问答') >= 0 && card.innerText.indexOf('历史 1 条') >= 0;
	})()`)
	body := lastLLMRequest()
	for _, want := range []string{"Document text", "Question:", "这篇文章讲什么"} {
		if !strings.Contains(body, want) {
			t.Errorf("document question misses %q: %s", want, body)
		}
	}

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EDocumentTranslateImages translates a body that shows pictures: the
// markup carries a marker per picture, and the card draws each picture at
// its marker.
func TestE2EDocumentTranslateImages(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL+"/pic"))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Right-click the article body: the document menu offers whole-body actions.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		d.querySelector('p').dispatchEvent(new w.MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: 20, clientY: 20,
		}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim() === '正文翻译')`)
	clickButton(t, p, "正文翻译")

	// The card draws the picture and the drawing where their markers land,
	// in the order the body showed them.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		if (!card) return false;
		const rich = card.querySelector('[data-lp-rich]');
		if (!rich) return false;
		const imgs = rich.querySelectorAll('img');
		return imgs.length === 2 &&
			imgs[0].src.indexOf('/pic.png') >= 0 &&
			imgs[1].classList.contains('lpSvg');
	})()`)

	// The request carried each picture at its marker.
	body := lastLLMRequest()
	if !strings.Contains(body, "# E2E Pictures") {
		t.Errorf("document markup missing from request: %s", body)
	}
	if !strings.Contains(body, "%%LP-IMG-2%%") {
		t.Errorf("document translation misses the drawing's marker: %s", body)
	}

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ETranslateFollowup follows up on a translation: the model receives
// the source text, the translation and the new question as one conversation.
func TestE2ETranslateFollowup(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Select and translate.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)
	clickButton(t, p, "翻译")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		return !!card && card.innerText.indexOf('你好，世界。') >= 0;
	})()`)

	// A translation has its own follow-up trigger; the field is hidden
	// until it is asked for.
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '追问')`)
	clickButton(t, p, "追问")
	waitFor(t, p, `document.querySelector('article[data-lp-kind="translate"] textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('article[data-lp-kind="translate"] textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '继续解释');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "发送")

	// The follow-up nests in the translation's own card. The mock answers
	// with its message count: source + translation + question. Both the
	// translation and the follow-up are rich bodies now.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		if (!card) return false;
		const rich = card.querySelectorAll('[data-lp-rich]');
		return rich.length === 2 && rich[rich.length - 1].innerText.indexOf('历史 3 条') >= 0;
	})()`)

	body := lastLLMRequest()
	for _, want := range []string{"Translate this text into Chinese", "**你好**，世界。", "继续解释"} {
		if !strings.Contains(body, want) {
			t.Errorf("follow-up request misses %q: %s", want, body)
		}
	}

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ENote writes a remark on a selection: the card carries the note,
// the source is marked, and no model call is involved.
func TestE2ENote(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Select the first paragraph and open the note form.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '标记')`)
	clickButton(t, p, "标记")

	// Write the remark and save it.
	waitFor(t, p, `!!document.querySelector('textarea')`)
	eval(t, p, `(() => {
		const ta = document.querySelector('textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '注意力机制的关键点，稍后再看。');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "保存")

	// The card holds the remark at once: no streaming, no follow-up box.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="note"]');
		if (!card) return false;
		if (card.innerText.indexOf('注意力机制的关键点') < 0) return false;
		if (card.querySelector('textarea')) return false;
		if (card.querySelector('.katex')) return false;
		return true;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	// The saved note can be edited in place, and the card follows.
	clickButton(t, p, "编辑")
	waitFor(t, p, `document.querySelector('article[data-lp-kind="note"] textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('article[data-lp-kind="note"] textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '注意力机制的关键点：稍后再看，补充并行计算。');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "保存")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="note"]');
		return !!card && card.innerText.indexOf('补充并行计算') >= 0 && !card.querySelector('textarea');
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EHistoryPanel expands the right history column: it starts
// collapsed, lists every document newest first, and a click restores the
// context a record was saved with.
func TestE2EHistoryPanel(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	now := time.Now().UnixMilli()
	older := time.Now().Add(-2 * time.Hour).UnixMilli()
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[
		{"kind":"html","title":"Newest Doc","url":%q,"source":"web","split":false,"splitWidth":440,"updatedAt":%d,"results":[]},
		{"kind":"html","title":"Oldest Doc","url":%q,"source":"web","split":true,"splitWidth":440,"updatedAt":%d,"results":[{"id":9003,"kind":"translate","sourceText":%q,"content":"历史内容。","status":"done"}]}
	]}`, articleURL+"/new", now, articleURL, older, text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	// Collapsed by default.
	waitFor(t, p, `document.querySelector('aside[aria-label="阅读历史"]') === null`)

	// Expanding lists every record, newest first.
	eval(t, p, `document.querySelector('button[aria-label="阅读历史"]').click()`)
	waitFor(t, p, fmt.Sprintf(`(() => {
		const items = [...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')];
		return items.length === 2 && items[0].title === %q && items[1].title === %q;
	})()`, articleURL+"/new", articleURL))

	// Search narrows the list by document title; saved result text alone
	// does not match.
	waitFor(t, p, `document.querySelector('aside[aria-label="阅读历史"] input[aria-label="搜索阅读历史"]')`)
	eval(t, p, `(() => {
		const input = document.querySelector('aside[aria-label="阅读历史"] input[aria-label="搜索阅读历史"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, 'oldest');
		input.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	waitFor(t, p, fmt.Sprintf(`(() => {
		const items = [...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')];
		return items.length === 1 && items[0].title === %q;
	})()`, articleURL))

	// A word that only appears in a saved result finds nothing.
	eval(t, p, `(() => {
		const input = document.querySelector('aside[aria-label="阅读历史"] input[aria-label="搜索阅读历史"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, '历史内容');
		input.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	waitFor(t, p, `document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]').length === 0`)

	// Clearing the search brings every record back.
	eval(t, p, `document.querySelector('aside[aria-label="阅读历史"] button[aria-label="清除搜索"]').click()`)
	waitFor(t, p, `document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]').length === 2`)

	// Both records are unopened, so both can be cleared; removing the
	// newest leaves the older one.
	waitFor(t, p, `document.querySelectorAll('aside[aria-label="阅读历史"] button[aria-label="从阅读历史中移除"]').length === 2`)
	eval(t, p, `document.querySelectorAll('aside[aria-label="阅读历史"] button[aria-label="从阅读历史中移除"]')[0].click()`)
	waitFor(t, p, fmt.Sprintf(`(() => {
		const items = [...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')];
		return items.length === 1 && items[0].title === %q;
	})()`, articleURL))

	// Clicking the remaining record brings back its document, result and mark.
	eval(t, p, `[...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')][0].click()`)
	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('历史内容') >= 0;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EAsk drives the ask flow: select, prompt, submit, answer.
func TestE2EAsk(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Select the first paragraph and open the ask form.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Ask'))`)
	clickButton(t, p, "Ask…")

	// Fill the prompt and submit.
	waitFor(t, p, `!!document.querySelector('textarea')`)
	eval(t, p, `(() => {
		const ta = document.querySelector('textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '用一句话解释');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "提交")

	// The answer streams in and renders as rich HTML: the Markdown of the
	// mock answer becomes strong and list markup, the math renders as
	// KaTeX, the mermaid fence becomes a diagram container, and the
	// raw-HTML vectors it carried are sanitized away.
	waitFor(t, p, `(() => {
		const cards = document.querySelectorAll('article[data-lp-kind="ask"]');
		if (cards.length !== 1) return false;
		const c = cards[0];
		if (!c.querySelector('[data-lp-rich] strong')) return false;
		if (!/你好/.test(c.querySelector('[data-lp-rich] strong').textContent)) return false;
		if (c.querySelectorAll('[data-lp-rich] li').length !== 2) return false;
		if (!c.querySelector('[data-lp-rich] .katex')) return false;
		// No formula is left as its delimited source.
		if (c.querySelector('[data-lp-rich]').innerText.indexOf('$$') >= 0) return false;
		// A $$…$$ written inside a sentence stays inline: display mode is
		// a block of its own and would split the sentence into lines.
		const sentence = [...c.querySelectorAll('[data-lp-rich] p')]
			.find(el => el.innerText.indexOf('勾股定理') >= 0);
		if (!sentence || sentence.querySelector('.katex-display')) return false;
		// A display formula on its own still is one display block.
		if (c.querySelectorAll('[data-lp-rich] .katex-display').length !== 1) return false;
		// The diagram draws despite the brace in its edge label.
		if (!c.querySelector('[data-lp-mermaid] svg')) return false;
		// The SVG fence renders as a diagram, not its source.
		const svg = c.querySelector('img.lpSvg');
		if (!svg || !/^data:image\/svg\+xml/.test(svg.getAttribute('src') || "")) return false;
		if (svg.naturalWidth === 0) return false;
		const html = c.querySelector('[data-lp-rich]').innerHTML;
		return !/<script/i.test(html) && !/onerror/i.test(html) && !/javascript:/i.test(html);
	})()`)

	// The follow-up trigger sits on the session's last card; the field is
	// hidden until it is asked for.
	waitFor(t, p, `(() => {
		return [...document.querySelectorAll('article')].filter(c =>
			[...c.querySelectorAll('button')].some(b => b.textContent.trim() === '追问')
		).length === 1;
	})()`)
	clickButton(t, p, "追问")
	waitFor(t, p, `document.querySelector('article textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('article textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '继续解释');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "发送")

	// The follow-up streams into the same card, with the whole history
	// riding along (3 turns: question, answer, follow-up), not a new card.
	waitFor(t, p, `(() => {
		const cards = document.querySelectorAll('article[data-lp-kind="ask"]');
		if (cards.length !== 1) return false;
		const rich = cards[0].querySelectorAll('[data-lp-rich]');
		if (rich.length !== 2) return false;
		const follow = rich[1];
		if (!/历史 3 条/.test(follow.innerText)) return false;
		if (!follow.querySelector('.katex')) return false;
		if (!follow.querySelector('[data-lp-mermaid]')) return false;
		const html = follow.innerHTML;
		return !/<script/i.test(html) && !/onerror/i.test(html) && !/javascript:/i.test(html);
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}
